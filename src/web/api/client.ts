export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const CSRF_COOKIE = 'tb_csrf';

function readCsrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  for (const part of document.cookie.split(';')) {
    const [rawName, ...rawValue] = part.split('=');
    if (rawName?.trim() === CSRF_COOKIE) {
      try {
        return decodeURIComponent(rawValue.join('=').trim()) || null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Fetch wrapper for the JSON API. Always sends cookies; on mutations
 * attaches the double-submit CSRF token from the `tb_csrf` cookie as
 * `x-csrf-token`. Throws `ApiError` with the server's `{error}` message
 * (or a status-based fallback) on non-2xx responses.
 */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    headers.delete('x-csrf-token');
  } else {
    const token = readCsrfToken();
    if (token) headers.set('x-csrf-token', token);
  }

  const res = await fetch(path, { ...init, method, headers, credentials: 'include' });

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const message =
      data !== null &&
      typeof data === 'object' &&
      'error' in data &&
      typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (${res.status})`;
    throw new ApiError(res.status, message);
  }

  return data as T;
}

export function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** What a failed request shows the user. */
export function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}
