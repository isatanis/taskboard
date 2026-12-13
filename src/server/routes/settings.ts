import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  requireSession,
  type AuthContext,
  type AuthEnv,
} from '../auth/middleware.js';
import { hashToken, newApiToken } from '../auth/tokens.js';
import { apiTokens } from '../db/schema.js';
import { createApiTokenRequestSchema } from '../../shared/contracts.js';

function error(c: AuthContext, status: ContentfulStatusCode, message: string) {
  return c.json({ error: message }, status);
}

async function parseJsonBody(c: AuthContext): Promise<unknown> {
  return c.req.json().catch(() => null);
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

/**
 * Settings endpoints: MCP bearer-token management. Every route requires a
 * session (`requireSession`); mounted after `csrfProtection` in `createApp`,
 * so mutations additionally require the `x-csrf-token` header.
 *
 * The plaintext token is returned exactly once (create, 201); the DB stores
 * only its hash, and the list endpoint selects metadata columns only.
 */
export function createSettingsRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.post('/api-tokens', requireSession, async (c) => {
    const parsed = createApiTokenRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    const token = newApiToken();
    const [row] = await db
      .insert(apiTokens)
      .values({ name: parsed.data.name, tokenHash: hashToken(token) })
      .returning({ id: apiTokens.id, name: apiTokens.name });

    return c.json({ id: row.id, name: row.name, token }, 201);
  });

  routes.get('/api-tokens', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    const rows = await db
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        createdAt: apiTokens.createdAt,
        lastUsedAt: apiTokens.lastUsedAt,
        revokedAt: apiTokens.revokedAt,
      })
      .from(apiTokens)
      .orderBy(asc(apiTokens.id));

    return c.json(rows);
  });

  routes.delete('/api-tokens/:id', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    const [row] = await db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(eq(apiTokens.id, id))
      .returning({ id: apiTokens.id });
    if (!row) return error(c, 404, 'Not found');

    return c.body(null, 204);
  });

  return routes;
}
