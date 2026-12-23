import { Hono } from 'hono';
import type { AuthEnv } from '../auth/middleware.js';
import {
  ATTACHMENT_DOWNLOAD_CSP,
  contentDispositionHeader,
  downloadContentType,
  downloadDisposition,
} from '../lib/attachments.js';
import { apiErrorResponse, error } from './http.js';
import { getAgentAttachment } from '../services/attachments.js';

function parsePositiveId(raw: string): number | null {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

/**
 * Token-authenticated raw download for agents. Mounted under `/mcp/` so it
 * shares the bearer check and rate limit with `/mcp` and never accepts a
 * session cookie.
 */
export function createMcpAttachmentRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/attachments/:id', async (c) => {
    const id = parsePositiveId(c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const stored = await getAgentAttachment(db, id);
      const contentType = downloadContentType(stored.meta.contentType);
      const disposition = downloadDisposition(stored.meta.contentType);
      return c.body(new Uint8Array(stored.bytes), 200, {
        'Content-Type': contentType,
        'Content-Disposition': contentDispositionHeader(stored.meta.filename, disposition),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': ATTACHMENT_DOWNLOAD_CSP,
        'Cache-Control': 'private',
        'Content-Length': String(stored.bytes.length),
      });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}
