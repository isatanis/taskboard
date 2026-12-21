import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AuthContext } from '../auth/middleware.js';
import { ApiError } from '../lib/errors.js';

export function error(c: AuthContext, status: ContentfulStatusCode, message: string) {
  return c.json({ error: message }, status);
}

/** Translates a service `ApiError` into the `{ error }` body; null otherwise. */
export function apiErrorResponse(c: AuthContext, err: unknown) {
  if (err instanceof ApiError) {
    return error(c, err.status as ContentfulStatusCode, err.message);
  }
  return null;
}

export async function parseJsonBody(c: AuthContext): Promise<unknown> {
  return c.req.json().catch(() => null);
}
