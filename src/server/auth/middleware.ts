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
  opts:
    | (() => number)
    | {
        maxFailures?: number;
        windowMs?: number;
        now?: () => number;
      } = {},
): LoginRateLimiter {
  const options = typeof opts === 'function' ? { now: opts } : opts;
  const maxFailures = options.maxFailures ?? 5;
  const windowMs = options.windowMs ?? 15 * 60 * 1000;
  const now = options.now ?? Date.now;
  // Sliding window: per-key failure timestamps, pruned to the last
  // `windowMs` on every read/write for that key, so sub-threshold failures
  // decay instead of accumulating forever.
  const failuresByKey = new Map<string, number[]>();

  function prune(key: string, at: number): number[] {
    const stamps = failuresByKey.get(key);
    if (!stamps) return [];
    const cutoff = at - windowMs;
    const live = stamps.filter((ts) => ts > cutoff);
    if (live.length === 0) failuresByKey.delete(key);
    else if (live.length !== stamps.length) failuresByKey.set(key, live);
    return live;
  }

  function sweepExpired(at: number): void {
    for (const key of [...failuresByKey.keys()]) prune(key, at);
  }

  return {
    isBlocked(key) {
      return prune(key, now()).length >= maxFailures;
    },
    recordFailure(key) {
      const at = now();
      const live = prune(key, at);
      live.push(at);
      failuresByKey.set(key, live);
      // Opportunistic sweep so abandoned keys cannot grow the map unbounded.
      if (failuresByKey.size > 1000) sweepExpired(at);
    },
    recordSuccess(key) {
      failuresByKey.delete(key);
    },
  };
}

export const loginRateLimiter: LoginRateLimiter = createLoginRateLimiter();

export const MCP_RATE_LIMIT = 120;
export const MCP_RATE_WINDOW_MS = 60 * 1000;

export interface McpRateLimiter {
  take(tokenId: number): number | null;
}

export function createMcpRateLimiter(
  opts: {
    maxRequests?: number;
    windowMs?: number;
    now?: () => number;
  } = {},
): McpRateLimiter {
  const maxRequests = opts.maxRequests ?? MCP_RATE_LIMIT;
  const windowMs = opts.windowMs ?? MCP_RATE_WINDOW_MS;
  const now = opts.now ?? Date.now;
  // Sliding window of accepted-request timestamps per token id. Rejected
  // takes are omitted so a client that keeps retrying recovers as earlier
  // accepted requests leave the window.
  const stampsByToken = new Map<number, number[]>();

  function prune(tokenId: number, at: number): number[] {
    const stamps = stampsByToken.get(tokenId);
    if (!stamps) return [];
    const cutoff = at - windowMs;
    const live = stamps.filter((ts) => ts > cutoff);
    if (live.length === 0) stampsByToken.delete(tokenId);
    else if (live.length !== stamps.length) stampsByToken.set(tokenId, live);
    return live;
  }

  function sweepExpired(at: number): void {
    for (const tokenId of [...stampsByToken.keys()]) prune(tokenId, at);
  }

  return {
    take(tokenId) {
      const at = now();
      const live = prune(tokenId, at);
      if (live.length >= maxRequests) {
        const retryAfterMs = live[0]! + windowMs - at;
        return Math.max(1, Math.ceil(retryAfterMs / 1000));
      }
      live.push(at);
      stampsByToken.set(tokenId, live);
      if (stampsByToken.size > 1000) sweepExpired(at);
      return null;
    },
  };
}

/**
 * Per-token `/mcp` request limit. Runs after `requireMcpToken` so a missing,
 * unknown, or revoked token still gets 401 and is not counted.
 */
export function limitMcpRequests(limiter: McpRateLimiter): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const retryAfter = limiter.take(c.get('mcpToken').id);
    if (retryAfter !== null) {
      return c.json({ error: 'Too many MCP requests. Try again later.' }, 429, {
        'Retry-After': String(retryAfter),
      });
    }
    await next();
  };
}

export function loginRateLimitKey(c: Context, email: string): string {
  // Trusted-proxy assumption: `x-real-ip` / `x-forwarded-for` are only
  // meaningful when the app sits behind a proxy that sets/strips them
  // (Coolify); client-supplied values in front of no trusted proxy would
  // let an attacker spoof their key. Prefer `x-real-ip`, else the LAST
  // (rightmost) `x-forwarded-for` hop — the entry appended by the nearest
  // trusted proxy — never the client-controlled first entry.
  const realIp = c.req.header('x-real-ip')?.trim();
  const forwarded = c.req.header('x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean);
  const ip = realIp || forwarded?.[forwarded.length - 1] || 'unknown';
  return `${ip}:${email.toLowerCase()}`;
}
