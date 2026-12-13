import { and, eq, ne, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { hashPassword, verifyPassword } from '../auth/password.js';
import {
  clearSessionCookies,
  issueSessionCookie,
  loginRateLimitKey,
  loginRateLimiter,
  requireSession,
  type AuthContext,
  type AuthEnv,
  type LoginRateLimiter,
} from '../auth/middleware.js';
import { sessions, users } from '../db/schema.js';
import {
  changePasswordRequestSchema,
  loginRequestSchema,
  setupRequestSchema,
} from '../../shared/contracts.js';

function error(c: AuthContext, status: ContentfulStatusCode, message: string) {
  return c.json({ error: message }, status);
}

async function parseJsonBody(c: AuthContext): Promise<unknown> {
  return c.req.json().catch(() => null);
}

// Auth JSON bodies are tiny (credentials only); cap them well below any
// legit payload so oversized bodies are rejected (413) before parsing.
const authBodyLimit = bodyLimit({
  maxSize: 64 * 1024,
  onError: (c) => c.json({ error: 'Payload too large' }, 413),
});

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

// Verified against when the email is unknown so login timing does not reveal
// whether an account exists. The plaintext is not a credential for any user.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$VcMSqgxxsztUaqNEHnWeCA$J3JHpV0iiDY3xXDvunp85IxnWXtDKCRsT4mLxwPjcI8';

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code ?? (err as { cause?: { code?: unknown } })?.cause?.code;
  return code === '23505';
}

/**
 * Pre-session entry points: `GET /setup-state`, `POST /setup`, `POST /login`.
 * These MUST be mounted before `csrfProtection` in `createApp` — they are
 * CSRF-exempt by mounting order (there is no session/CSRF cookie yet).
 * `GET /setup-state` is public (no session required): the SPA probes it
 * before anything else to route an unconfigured app to `/setup`.
 */
export function createAuthEntryRoutes(
  rateLimiter: LoginRateLimiter = loginRateLimiter,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/setup-state', async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    const existing = await db.select({ id: users.id }).from(users).limit(1);
    return c.json({ needsSetup: existing.length === 0 });
  });

  routes.post('/setup', authBodyLimit, async (c) => {
    const parsed = setupRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const { email, password } = parsed.data;

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    // Single-user invariant: a bare existence-check -> hash -> insert check
    // is racy (two concurrent setups with different emails both pass the
    // check). Serialize setups with a transaction-scoped advisory lock taken
    // BEFORE the existence check, and insert inside the same transaction.
    const created = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(727272)`);
      const existing = await tx.select({ id: users.id }).from(users).limit(1);
      if (existing.length > 0) return null;
      const passwordHash = await hashPassword(password);
      try {
        const [user] = await tx
          .insert(users)
          .values({ email, passwordHash })
          .returning({ id: users.id, email: users.email });
        return user;
      } catch (err) {
        // Lost a setup race against the existence check above.
        if (isUniqueViolation(err)) return null;
        throw err;
      }
    });
    if (!created) return error(c, 404, 'Not found');
    const user = created;

    await issueSessionCookie(c, user.id);
    return c.json({ id: user.id, email: user.email }, 201);
  });

  routes.post('/login', authBodyLimit, async (c) => {
    const parsed = loginRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const { email, password } = parsed.data;

    const key = loginRateLimitKey(c, email);
    if (rateLimiter.isBlocked(key)) {
      return error(c, 429, 'Too many failed login attempts. Try again later.');
    }

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !ok) {
      rateLimiter.recordFailure(key);
      return error(c, 401, 'Invalid email or password');
    }

    rateLimiter.recordSuccess(key);
    await issueSessionCookie(c, user.id);
    return c.json({ id: user.id, email: user.email });
  });

  return routes;
}

/**
 * Session-protected endpoints: `POST /logout`, `GET /me`,
 * `POST /change-password`. Mounted AFTER `csrfProtection` in `createApp`,
 * so mutations additionally require the `x-csrf-token` header.
 */
export function createSessionAuthRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.post('/logout', requireSession, async (c) => {
    const db = c.get('db');
    if (db) {
      await db.delete(sessions).where(eq(sessions.id, c.get('sessionId')));
    }
    clearSessionCookies(c);
    return c.json({ ok: true });
  });

  routes.get('/me', requireSession, async (c) => {
    const user = c.get('user');
    return c.json({ id: user.id, email: user.email });
  });

  routes.post('/change-password', authBodyLimit, requireSession, async (c) => {
    const parsed = changePasswordRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const { currentPassword, newPassword } = parsed.data;

    const user = c.get('user');
    const ok = await verifyPassword(currentPassword, user.passwordHash);
    if (!ok) return error(c, 401, 'Current password is incorrect');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    const passwordHash = await hashPassword(newPassword);
    // Revoke every other session in the same transaction as the hash
    // update: a stolen session elsewhere stops working immediately, while
    // the session performing the change stays signed in.
    const currentSessionId = c.get('sessionId');
    await db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash }).where(eq(users.id, user.id));
      await tx
        .delete(sessions)
        .where(and(eq(sessions.userId, user.id), ne(sessions.id, currentSessionId)));
    });
    return c.json({ ok: true });
  });

  return routes;
}
