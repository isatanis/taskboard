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

function applyAuthHeaders(method: string, headers: Headers): void {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    headers.delete('x-csrf-token');
  } else {
    const token = readCsrfToken();
    if (token) headers.set('x-csrf-token', token);
  }
}

function parseJsonBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function apiErrorFromBody(status: number, data: unknown): ApiError {
  const message =
    data !== null &&
    typeof data === 'object' &&
    'error' in data &&
    typeof (data as { error: unknown }).error === 'string'
      ? (data as { error: string }).error
      : `Request failed (${status})`;
  return new ApiError(status, message);
}

function isBinaryBody(body: BodyInit | null | undefined): boolean {
  if (body === null || body === undefined) return false;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return true;
  return typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body);
}

export interface ApiProgress {
  loaded: number;
  total: number;
}

export interface ApiCallOptions {
  onProgress?: (progress: ApiProgress) => void;
}

function apiWithXhr<T>(
  path: string,
  method: string,
  headers: Headers,
  body: XMLHttpRequestBodyInit | null,
  onProgress: ((progress: ApiProgress) => void) | undefined,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.withCredentials = true;
    headers.forEach((value, key) => {
      xhr.setRequestHeader(key, value);
    });
    if (onProgress !== undefined) {
      xhr.upload.onprogress = (event) => {
        onProgress({
          loaded: event.loaded,
          total: event.lengthComputable ? event.total : 0,
        });
      };
    }
    xhr.onload = () => {
      const data = parseJsonBody(xhr.responseText);
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(apiErrorFromBody(xhr.status, data));
        return;
      }
      resolve(data as T);
    };
    xhr.onerror = () => {
      reject(new ApiError(0, 'Something went wrong. Please try again.'));
    };
    xhr.send(body);
  });
}

/**
 * Fetch wrapper for the JSON API. Always sends cookies; on mutations
 * attaches the double-submit CSRF token from the `tb_csrf` cookie as
 * `x-csrf-token`. Throws `ApiError` with the server's `{error}` message
 * (or a status-based fallback) on non-2xx responses.
 *
 * Binary bodies (File, Blob, ArrayBuffer) and calls that ask for upload
 * progress go through XMLHttpRequest so the browser can report bytes sent.
 */
export async function api<T>(
  path: string,
  init: RequestInit = {},
  options: ApiCallOptions = {},
): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  applyAuthHeaders(method, headers);

  if (options.onProgress !== undefined || isBinaryBody(init.body ?? null)) {
    return apiWithXhr<T>(
      path,
      method,
      headers,
      (init.body ?? null) as XMLHttpRequestBodyInit | null,
      options.onProgress,
    );
  }

  const res = await fetch(path, { ...init, method, headers, credentials: 'include' });

  const text = await res.text();
  const data = parseJsonBody(text);

  if (!res.ok) {
    throw apiErrorFromBody(res.status, data);
  }

  return data as T;
}

export interface ApiBlobResponse {
  blob: Blob;
  contentType: string;
  disposition: string;
}

/** Session GET of a binary response, used for attachment downloads. */
export async function apiBlob(path: string): Promise<ApiBlobResponse> {
  const res = await fetch(path, { method: 'GET', credentials: 'include' });
  if (!res.ok) {
    const text = await res.text();
    throw apiErrorFromBody(res.status, parseJsonBody(text));
  }
  return {
    blob: await res.blob(),
    contentType: res.headers.get('content-type') ?? '',
    disposition: res.headers.get('content-disposition') ?? '',
  };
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
