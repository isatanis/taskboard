import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireSession, type AuthContext, type AuthEnv } from '../auth/middleware.js';
import { ApiError } from '../lib/errors.js';
import { createInboxService, type InboxOrder } from '../services/inbox.js';
import {
  inboxSourceKindSchema,
  snoozeInboxItemRequestSchema,
  type InboxSourceKind,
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

function parseSourceRef(
  c: AuthContext,
): { ok: true; sourceKind: InboxSourceKind; sourceId: number } | { ok: false; response: ReturnType<typeof error> } {
  const parsedKind = inboxSourceKindSchema.safeParse(c.req.param('sourceKind'));
  if (!parsedKind.success) {
    return { ok: false, response: error(c, 404, 'Not found') };
  }
  const sourceId = Number(c.req.param('sourceId'));
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    return { ok: false, response: error(c, 404, 'Not found') };
  }
  return { ok: true, sourceKind: parsedKind.data, sourceId };
}

/**
 * Personal inbox endpoints (TB-2). Every route requires a session; mounted
 * after `csrfProtection` in `createApp`, so mutations additionally require
 * the `x-csrf-token` header. Handlers stay thin: all derivation and
 * read/snooze state lives in `createInboxService`.
 *
 * Marking an issue's items read is an explicit owner action here (the web
 * UI calls it when the issue page opens) — deliberately NOT inside the
 * issues service's `getIssueByKey`, which MCP agents also call and must
 * never clear the owner's inbox by reading.
 */
export function createInboxRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/', requireSession, async (c) => {
    const orderRaw = c.req.query('order');
    let order: InboxOrder = 'newest';
    if (orderRaw !== undefined) {
      if (orderRaw !== 'newest' && orderRaw !== 'unread_first') {
        return error(c, 400, 'order must be "newest" or "unread_first"');
      }
      order = orderRaw;
    }

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      return c.json(await createInboxService(db).listInbox(order));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/unread-count', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const svc = createInboxService(db);
      const [unreadCount, attentionCount] = await Promise.all([
        svc.getUnreadCount(),
        svc.getAttentionCount(),
      ]);
      return c.json({ unreadCount, attentionCount });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/read-all', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const updated = await createInboxService(db).markAllRead();
      return c.json({ updated });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  // Registered before the generic `/:sourceKind/:sourceId/...` routes so
  // the static `issue` segment wins over the parameter segment.
  routes.post('/issue/:key/read', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const updated = await createInboxService(db).markIssueRead(c.req.param('key'));
      return c.json({ updated });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/:sourceKind/:sourceId/read', requireSession, async (c) => {
    const parsedRef = parseSourceRef(c);
    if (!parsedRef.ok) return parsedRef.response;

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const updated = await createInboxService(db).markItemRead(
        parsedRef.sourceKind,
        parsedRef.sourceId,
      );
      return c.json({ updated });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/:sourceKind/:sourceId/snooze', requireSession, async (c) => {
    const parsedRef = parseSourceRef(c);
    if (!parsedRef.ok) return parsedRef.response;

    const parsed = snoozeInboxItemRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const updated = await createInboxService(db).snoozeItem(
        parsedRef.sourceKind,
        parsedRef.sourceId,
        parsed.data.preset,
      );
      return c.json({ updated });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}
