import { eq } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Db } from '../db/client.js';
import { apiTokens, sessions, users } from '../db/schema.js';
import { hashToken, newSessionToken } from './tokens.js';

export const SESSION_COOKIE = 'tb_session';
export const CSRF_COOKIE = 'tb_csrf';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface SessionUser {
  id: number;
  email: string;
  passwordHash: string;
}

/**
 * Narrowed bearer-token identity handed to MCP handlers. Deliberately
 * excludes `tokenHash` (and timestamps): handlers must never see or log
 * the full `api_tokens` row.
 */
export interface McpToken {
  id: number;
  name: string;
}

export interface AuthVariables {
  db: Db;
  user: SessionUser;
  sessionId: number;
  mcpToken: McpToken;
}

export type AuthEnv = { Variables: AuthVariables };
export type AuthContext = Context<AuthEnv>;

interface LoadedSession {
  sessionId: number;
  user: SessionUser;
}

async function loadSession(c: AuthContext): Promise<LoadedSession | null> {
  const db = c.get('db');
  if (!db) return null;
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;

  const rows = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.tokenHash, hashToken(token)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;

  if (row.session.expiresAt.getTime() <= Date.now()) {
    await db.delete(sessions).where(eq(sessions.id, row.session.id));
    return null;
  }

  await db
    .update(sessions)
    .set({ lastUsedAt: new Date() })
    .where(eq(sessions.id, row.session.id));

  return {
    sessionId: row.session.id,
    user: {
      id: row.user.id,
      email: row.user.email,
      passwordHash: row.user.passwordHash,
    },
  };
}

export const requireSession: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const loaded = await loadSession(c);
  if (!loaded) return c.json({ error: 'Unauthorized' }, 401);
  c.set('user', loaded.user);
  c.set('sessionId', loaded.sessionId);
  await next();
};

export const optionalSession: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const loaded = await loadSession(c);
  if (loaded) {
    c.set('user', loaded.user);
    c.set('sessionId', loaded.sessionId);
  }
  await next();
};

/**
 * Creates a fresh session row for `userId` and sets the `tb_session`
 * (httpOnly) + `tb_csrf` (JS-readable, for double-submit CSRF) cookies.
 * Reads the Db from context variables (set by `createApp`).
 */
export async function issueSessionCookie(
  c: AuthContext,
  userId: number,
): Promise<{ sessionId: number; expiresAt: Date }> {
  const db = c.get('db');
  if (!db) throw new Error('issueSessionCookie requires a db in context variables');

  const token = newSessionToken();
  const csrfToken = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  const [session] = await db
    .insert(sessions)
    .values({ userId, tokenHash: hashToken(token), expiresAt })
    .returning({ id: sessions.id });

  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
  setCookie(c, CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });

  return { sessionId: session.id, expiresAt };
}

export function clearSessionCookies(c: AuthContext): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
  deleteCookie(c, CSRF_COOKIE, { path: '/', secure: true });
}

/**
 * Bearer-token guard for the MCP endpoint: reads `Authorization: Bearer …`,
 * looks the token up in `api_tokens` by hash, and rejects with 401 when the
 * header is missing/malformed or the token is unknown/revoked. On success it
 * sets `c.set('mcpToken', { id, name })` (narrowed — never the `tokenHash`)
 * and touches `last_used_at`. Deliberately independent of session
 * cookies/CSRF — MCP clients carry only the token.
 */
export const requireMcpToken: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const db = c.get('db');
  if (!db) return c.json({ error: 'Unauthorized' }, 401);

  const match = /^Bearer\s+(.+)$/i.exec((c.req.header('authorization') ?? '').trim());
  const token = match?.[1]?.trim();
  if (!token) return c.json({ error: 'Unauthorized' }, 401);

  const [row] = await db
    .select({ id: apiTokens.id, name: apiTokens.name, revokedAt: apiTokens.revokedAt })
    .from(apiTokens)
    .where(eq(apiTokens.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.revokedAt) return c.json({ error: 'Unauthorized' }, 401);

  const now = new Date();
  await db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.id));
  c.set('mcpToken', { id: row.id, name: row.name });
  await next();
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Double-submit CSRF check for mutations: the `x-csrf-token` header must
 * equal the `tb_csrf` cookie. Mount on `/api/v1/*` BEFORE any non-entry
 * routes and AFTER the pre-session entry points (`POST /auth/setup`,
 * `POST /auth/login`), which are exempt by mounting order (see `createApp`).
 */
export const csrfProtection: MiddlewareHandler<AuthEnv> = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method.toUpperCase())) return next();
  const cookie = getCookie(c, CSRF_COOKIE);
  const header = c.req.header('x-csrf-token');
  if (!cookie || !header || header !== cookie) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  await next();
};

export interface LoginRateLimiter {
  isBlocked(key: string): boolean;
  recordFailure(key: string): void;
  recordSuccess(key: string): void;
}

export function createLoginRateLimiter(
  opts: {
    maxFailures?: number;
    windowMs?: number;
    now?: () => number;
  } = {},
): LoginRateLimiter {
  const maxFailures = opts.maxFailures ?? 5;
  const windowMs = opts.windowMs ?? 15 * 60 * 1000;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, { failures: number; blockedUntil: number }>();

  function liveEntry(key: string): { failures: number; blockedUntil: number } | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.blockedUntil > 0 && now() >= entry.blockedUntil) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  }

  return {
    isBlocked(key) {
      const entry = liveEntry(key);
      return entry !== undefined && entry.failures >= maxFailures;
    },
    recordFailure(key) {
      const entry = liveEntry(key) ?? { failures: 0, blockedUntil: 0 };
      entry.failures += 1;
      if (entry.failures >= maxFailures) {
        entry.blockedUntil = now() + windowMs;
      }
      entries.set(key, entry);
    },
    recordSuccess(key) {
      entries.delete(key);
    },
  };
}

export const loginRateLimiter: LoginRateLimiter = createLoginRateLimiter();

export function loginRateLimitKey(c: Context, email: string): string {
  const ip =
    c.req.header('x-real-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown';
  return `${ip}:${email.toLowerCase()}`;
}
