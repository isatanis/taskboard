import { Hono } from 'hono';
import { requireSession, type AuthContext, type AuthEnv } from '../auth/middleware.js';
import {
  ATTACHMENT_DOWNLOAD_CSP,
  ATTACHMENT_MAX_BODY_BYTES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_TOO_LARGE_MESSAGE,
  contentDispositionHeader,
  downloadContentType,
  downloadDisposition,
} from '../lib/attachments.js';
import { ApiError } from '../lib/errors.js';
import { readBodyCapped } from '../lib/readBodyCapped.js';
import { createAttachmentsService } from '../services/attachments.js';
import { apiErrorResponse, error } from './http.js';

function parsePositiveId(raw: string): number | null {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

function isMultipart(contentType: string | undefined): boolean {
  return (contentType ?? '').toLowerCase().includes('multipart/form-data');
}

async function parseUploadedFile(
  c: AuthContext,
  raw: Buffer,
): Promise<{ filename: string; bytes: Buffer }> {
  const contentType = c.req.header('content-type');
  if (isMultipart(contentType)) {
    const request = new Request('http://attachment.local/upload', {
      method: 'POST',
      headers: { 'content-type': contentType! },
      body: new Uint8Array(raw),
    });
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new ApiError(400, 'Upload one file per request');
    }
    const files: File[] = [];
    for (const value of form.values()) {
      if (value instanceof File) files.push(value);
    }
    if (files.length !== 1) throw new ApiError(400, 'Upload one file per request');
    const file = files[0]!;
    const bytes = Buffer.from(await file.arrayBuffer());
    const filename = file.name || c.req.query('filename') || '';
    return { filename, bytes };
  }

  const filename = c.req.query('filename') ?? '';
  return { filename, bytes: raw };
}

async function readUploadBody(c: AuthContext): Promise<Buffer> {
  const multipart = isMultipart(c.req.header('content-type'));
  const cap = multipart ? ATTACHMENT_MAX_BODY_BYTES : ATTACHMENT_MAX_BYTES;
  const raw = await readBodyCapped(c.req.raw.body, cap);
  if (raw === null) throw new ApiError(413, ATTACHMENT_TOO_LARGE_MESSAGE);
  return raw;
}

async function handleUpload(c: AuthContext, issueId?: number) {
  const db = c.get('db');
  if (!db) return error(c, 500, 'Internal server error');

  try {
    const raw = await readUploadBody(c);
    const file = await parseUploadedFile(c, raw);
    const stored = await createAttachmentsService(db).upload({
      uploadedBy: c.get('user').id,
      filename: file.filename,
      bytes: file.bytes,
      issueId,
    });
    return c.json(stored, 201);
  } catch (err) {
    const response = apiErrorResponse(c, err);
    if (response) return response;
    throw err;
  }
}

/**
 * Owner attachment endpoints. Every route requires a session; mounted after
 * `csrfProtection`, so upload and delete also require the CSRF header.
 * Agents have no attachment surface in this slice.
 */
export function createAttachmentRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.post('/', requireSession, async (c) => handleUpload(c));

  routes.get('/:id', requireSession, async (c) => {
    const id = parsePositiveId(c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const stored = await createAttachmentsService(db).getForDownload(id, c.get('user').id);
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

  routes.delete('/:id', requireSession, async (c) => {
    const id = parsePositiveId(c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      await createAttachmentsService(db).remove(id, c.get('user').id);
      return c.body(null, 204);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}

export function createIssueAttachmentRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/:id/attachments', requireSession, async (c) => {
    const id = parsePositiveId(c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      return c.json(await createAttachmentsService(db).listForIssue(id));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/:id/attachments', requireSession, async (c) => {
    const id = parsePositiveId(c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    return handleUpload(c, id);
  });

  return routes;
}
