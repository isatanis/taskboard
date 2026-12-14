import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireSession, type AuthContext, type AuthEnv } from '../auth/middleware.js';
import { ApiError } from '../lib/errors.js';
import {
  createAutomationsService,
  toAutomationResponse,
} from '../services/automations.js';
import {
  createAutomationRequestSchema,
  updateAutomationRequestSchema,
} from '../../shared/contracts.js';

function error(c: AuthContext, status: ContentfulStatusCode, message: string) {
  return c.json({ error: message }, status);
}

async function parseJsonBody(c: AuthContext): Promise<unknown> {
  return c.req.json().catch(() => null);
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

/** Translates a service `ApiError` into the `{ error }` body; null otherwise. */
function apiErrorResponse(c: AuthContext, err: unknown) {
  if (err instanceof ApiError) {
    return error(c, err.status as ContentfulStatusCode, err.message);
  }
  return null;
}

/**
 * Automation endpoints. Every route requires a session (`requireSession`);
 * mounted after `csrfProtection` in `createApp`, so mutations additionally
 * require the `x-csrf-token` header.
 */
export function createAutomationsRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const rows = await createAutomationsService(db).listAutomations();
      return c.json(rows.map(toAutomationResponse));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/', requireSession, async (c) => {
    const parsed = createAutomationRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const row = await createAutomationsService(db).createAutomation(parsed.data);
      return c.json(toAutomationResponse(row), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.patch('/:id', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const parsed = updateAutomationRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const row = await createAutomationsService(db).updateAutomation(id, parsed.data);
      return c.json(toAutomationResponse(row));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.delete('/:id', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      await createAutomationsService(db).deleteAutomation(id);
      return c.body(null, 204);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}
