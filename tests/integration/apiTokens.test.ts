import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

type App = ReturnType<typeof createApp>;
let app: App;

function setCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const combined = res.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function cookieMap(res: Response): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of setCookies(res)) {
    const [pair] = line.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) map.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }
  return map;
}

function cookieHeader(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function postJson(
  path: string,
  body: unknown,
  opts: { cookie?: string; csrfToken?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrfToken) headers['x-csrf-token'] = opts.csrfToken;
  return app.request(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

interface Session {
  cookie: string;
  csrfToken: string;
}

async function setupSession(): Promise<Session> {
  const res = await postJson('/api/v1/auth/setup', { email: EMAIL, password: PASSWORD });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! };
}

async function createToken(
  session: Session,
  name = 'test token',
): Promise<{ id: number; name: string; token: string }> {
  const res = await postJson(
    '/api/v1/settings/api-tokens',
    { name },
    { cookie: session.cookie, csrfToken: session.csrfToken },
  );
  expect(res.status).toBe(201);
  return res.json();
}

async function listTokens(session: Session): Promise<Response> {
  return app.request('/api/v1/settings/api-tokens', {
    headers: { cookie: session.cookie },
  });
}

async function deleteToken(session: Session, id: number): Promise<Response> {
  return app.request(`/api/v1/settings/api-tokens/${id}`, {
    method: 'DELETE',
    headers: { cookie: session.cookie, 'x-csrf-token': session.csrfToken },
  });
}

async function probeMcp(token?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return app.request('/mcp', { method: 'POST', headers });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('api tokens (settings + /mcp guard)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('create returns tb_ plaintext once; DB stores only the hash', async () => {
    const session = await setupSession();
    const created = await createToken(session, 'my laptop');

    expect(created.id).toEqual(expect.any(Number));
    expect(created.name).toBe('my laptop');
    expect(created.token).toMatch(/^tb_[A-Za-z0-9_-]+$/);
    // Exactly these fields: plaintext is returned here and nowhere else.
    expect(Object.keys(created).sort()).toEqual(['id', 'name', 'token']);

    const rows = await testDb.select().from(apiTokens);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(created.id);
    expect(rows[0].name).toBe('my laptop');
    expect(rows[0].tokenHash).toBe(hashToken(created.token));
    expect(rows[0].revokedAt).toBeNull();
    expect(rows[0].lastUsedAt).toBeNull();
    expect(JSON.stringify(rows[0])).not.toContain(created.token);
  });

  it('list returns metadata only (no plaintext, no hashes)', async () => {
    const session = await setupSession();
    const created = await createToken(session, 'my laptop');

    const res = await listTokens(session);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(body[0].id).toBe(created.id);
    expect(body[0].name).toBe('my laptop');
    expect(body[0].createdAt).toEqual(expect.any(String));
    expect(body[0].lastUsedAt).toBeNull();
    expect(body[0].revokedAt).toBeNull();
    expect(body[0].token).toBeUndefined();
    expect(body[0].tokenHash).toBeUndefined();

    const raw = JSON.stringify(body);
    expect(raw).not.toContain(created.token);
    expect(raw).not.toContain(hashToken(created.token));
  });

  it('create with a missing/blank name returns 400 and stores nothing', async () => {
    const session = await setupSession();
    for (const body of [{}, { name: '' }, { name: '   ' }, { name: 42 }]) {
      const res = await postJson('/api/v1/settings/api-tokens', body, {
        cookie: session.cookie,
        csrfToken: session.csrfToken,
      });
      expect(res.status).toBe(400);
    }
    expect(await testDb.select().from(apiTokens)).toHaveLength(0);
  });

  it('unauthenticated REST calls are rejected (401) and store nothing', async () => {
    const list = await app.request('/api/v1/settings/api-tokens');
    expect(list.status).toBe(401);
    expect(await list.json()).toEqual({ error: 'Unauthorized' });

    // Mutations are stopped by the CSRF gate (403) before the session check
    // when no CSRF cookie/header pair is present; with a matching pair but
    // no session cookie they reach requireSession and answer 401.
    const csrfPair = { cookie: 'tb_csrf=pair-value', 'x-csrf-token': 'pair-value' };
    const create = await app.request('/api/v1/settings/api-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...csrfPair },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(create.status).toBe(401);

    const del = await app.request('/api/v1/settings/api-tokens/1', {
      method: 'DELETE',
      headers: csrfPair,
    });
    expect(del.status).toBe(401);

    expect(await testDb.select().from(apiTokens)).toHaveLength(0);
  });

  it('session mutations without x-csrf-token return 403 (no token created)', async () => {
    const session = await setupSession();

    const create = await postJson(
      '/api/v1/settings/api-tokens',
      { name: 'x' },
      { cookie: session.cookie },
    );
    expect(create.status).toBe(403);
    expect(await testDb.select().from(apiTokens)).toHaveLength(0);

    const created = await createToken(session);
    const del = await app.request(`/api/v1/settings/api-tokens/${created.id}`, {
      method: 'DELETE',
      headers: { cookie: session.cookie },
    });
    expect(del.status).toBe(403);
    const [row] = await testDb.select().from(apiTokens);
    expect(row.revokedAt).toBeNull();
  });

  it('/mcp without an Authorization header returns 401', async () => {
    const res = await probeMcp();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('/mcp with an unknown or malformed bearer token returns 401', async () => {
    const unknown = await probeMcp('tb_does-not-exist');
    expect(unknown.status).toBe(401);

    const wrongScheme = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Token abc123' },
    });
    expect(wrongScheme.status).toBe(401);

    const emptyBearer = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' },
    });
    expect(emptyBearer.status).toBe(401);
  });

  it('valid token passes the /mcp guard (reaches the MCP transport) and touches last_used_at', async () => {
    const session = await setupSession();
    const created = await createToken(session);

    const res = await probeMcp(created.token);
    // Guard passed: the transport answers (406 for a bare probe without an
    // MCP Accept header/body) instead of the guard's 401.
    expect(res.status).not.toBe(401);

    const [row] = await testDb
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.id, created.id));
    expect(row.lastUsedAt).not.toBeNull();
    expect(row.lastUsedAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(row.lastUsedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('DELETE revokes (204, revoked_at set) and the revoked token then gets 401 on /mcp', async () => {
    const session = await setupSession();
    const created = await createToken(session);

    const before = await probeMcp(created.token);
    expect(before.status).not.toBe(401);

    const del = await deleteToken(session, created.id);
    expect(del.status).toBe(204);
    expect(await del.text()).toBe('');

    const [row] = await testDb
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.id, created.id));
    expect(row.revokedAt).not.toBeNull();

    // Revoked tokens still appear in metadata with revokedAt set, hash-free.
    const list = await listTokens(session);
    // listTokens returns Response; read body.
    const body = await list.json();
    expect(body).toHaveLength(1);
    expect(body[0].revokedAt).toEqual(expect.any(String));
    expect(JSON.stringify(body)).not.toContain(hashToken(created.token));

    const after = await probeMcp(created.token);
    expect(after.status).toBe(401);
  });

  it('DELETE of an unknown id returns 404', async () => {
    const session = await setupSession();
    const res = await deleteToken(session, 999999);
    expect(res.status).toBe(404);
  });

  it('/mcp does not require a session cookie (bearer only)', async () => {
    const session = await setupSession();
    const created = await createToken(session);
    // No cookie at all: the bearer token alone passes the guard.
    const res = await app.request('/mcp', {
      method: 'GET',
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.status).not.toBe(401);
  });
});
