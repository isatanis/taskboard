import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, ApiError } from '../../src/web/api/client.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('document', { cookie: 'tb_session=abc; tb_csrf=csrf-token-123' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api()', () => {
  it('mutation sends x-csrf-token read from the tb_csrf cookie and credentials include', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { id: 1, email: 'a@b.co' }));
    const result = await api('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.co', password: 'long-password-12' }),
    });
    expect(result).toEqual({ id: 1, email: 'a@b.co' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/setup');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf-token-123');
  });

  it('GET does not send x-csrf-token but still includes credentials', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { needsSetup: false }));
    await api('/api/v1/auth/setup-state');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('x-csrf-token')).toBeNull();
  });

  it('GET/HEAD/OPTIONS strip a caller-supplied x-csrf-token', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, {}));
    await api('/api/v1/auth/setup-state', { headers: { 'x-csrf-token': 'caller-supplied' } });
    await api('/api/v1/auth/setup-state', {
      method: 'HEAD',
      headers: { 'X-CSRF-Token': 'caller-supplied' },
    });
    await api('/api/v1/auth/setup-state', {
      method: 'OPTIONS',
      headers: { 'x-csrf-token': 'caller-supplied' },
    });
    for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(new Headers(init.headers).get('x-csrf-token')).toBeNull();
    }
  });

  it('malformed percent-encoding in tb_csrf is treated as a missing token (no URIError)', async () => {
    vi.stubGlobal('document', { cookie: 'tb_csrf=%E0%A4%A' });
    fetchMock.mockResolvedValue(jsonResponse(201, { id: 1 }));
    const result = await api('/api/v1/auth/setup', { method: 'POST' });
    expect(result).toEqual({ id: 1 });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('x-csrf-token')).toBeNull();
  });

  it('401 JSON {error} rejects with ApiError status 401 and the server message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: 'Invalid email or password' }));
    const err = await api('/api/v1/auth/login', { method: 'POST' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).message).toBe('Invalid email or password');
  });

  it('non-JSON error body rejects with ApiError carrying the HTTP status', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));
    const err = await api('/api/v1/projects').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(500);
  });
});
