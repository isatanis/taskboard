import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { users, sessions } from '../../src/server/db/schema.js';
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
    const eq = pair.indexOf('=');
    if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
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

async function setupUser(): Promise<{ res: Response; cookies: Map<string, string> }> {
  const res = await postJson('/api/v1/auth/setup', { email: EMAIL, password: PASSWORD });
  return { res, cookies: cookieMap(res) };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('auth routes', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('setup creates the user + session cookies (201)', async () => {
    const { res, cookies } = await setupUser();
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: expect.any(Number), email: EMAIL });

    const lines = setCookies(res);
    const sessionLine = lines.find((l) => l.startsWith('tb_session='));
    const csrfLine = lines.find((l) => l.startsWith('tb_csrf='));
    expect(sessionLine).toBeDefined();
    expect(sessionLine).toContain('HttpOnly');
    expect(sessionLine).toContain('Secure');
    expect(sessionLine).toContain('SameSite=Lax');
    expect(sessionLine).toContain('Path=/');
    expect(sessionLine).toContain('Max-Age=2592000');
    expect(csrfLine).toBeDefined();
    expect(csrfLine).not.toContain('HttpOnly');
    expect(cookies.get('tb_session')).toBeTruthy();
    expect(cookies.get('tb_csrf')).toBeTruthy();

    const userRows = await testDb.select().from(users);
    expect(userRows).toHaveLength(1);
    expect(userRows[0].email).toBe(EMAIL);
    const sessionRows = await testDb.select().from(sessions);
    expect(sessionRows).toHaveLength(1);
    // DB stores only the hash of the raw cookie token.
    expect(sessionRows[0].tokenHash).toBe(hashToken(cookies.get('tb_session')!));
    expect(sessionRows[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
  });

  it('setup-state is public: needsSetup true with no users, false after setup', async () => {
    const before = await app.request('/api/v1/auth/setup-state');
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ needsSetup: true });

    await setupUser();

    const after = await app.request('/api/v1/auth/setup-state');
    expect(after.status).toBe(200);
    expect(await after.json()).toEqual({ needsSetup: false });
  });

  it('second setup returns 404 once a user exists', async () => {
    const first = await setupUser();
    expect(first.res.status).toBe(201);
    const second = await postJson('/api/v1/auth/setup', {
      email: 'other@example.com',
      password: PASSWORD,
    });
    expect(second.status).toBe(404);
    expect((await testDb.select().from(users))).toHaveLength(1);
  });

  it('concurrent setups with different emails create exactly one user ([201, 404])', async () => {
    const results = await Promise.all([
      postJson('/api/v1/auth/setup', { email: 'first@example.com', password: PASSWORD }),
      postJson('/api/v1/auth/setup', { email: 'second@example.com', password: PASSWORD }),
    ]);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 404]);
    expect(await testDb.select().from(users)).toHaveLength(1);
  });

  it('setup with a password shorter than 12 chars returns 400 and creates no user', async () => {
    const res = await postJson('/api/v1/auth/setup', { email: EMAIL, password: 'short' });
    expect(res.status).toBe(400);
    expect((await testDb.select().from(users))).toHaveLength(0);
  });

  it('login with wrong password returns 401, and the 6th attempt is rate-limited (429)', async () => {
    await setupUser();
    for (let i = 0; i < 5; i++) {
      const res = await postJson('/api/v1/auth/login', { email: EMAIL, password: 'wrong-password' });
      expect(res.status).toBe(401);
    }
    // Blocked before credential verification, so even the correct password is refused.
    const sixth = await postJson('/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(sixth.status).toBe(429);
  });

  it('login returns a generic 401 for an unknown email and for a malformed stored hash', async () => {
    const unknown = await postJson('/api/v1/auth/login', {
      email: 'nobody@example.com',
      password: PASSWORD,
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'Invalid email or password' });

    // verifyPassword must not throw on a malformed stored hash (Task 1.1
    // carry-forward): login answers the same generic 401, never a 500.
    await testDb.insert(users).values({ email: EMAIL, passwordHash: 'not-a-real-hash' });
    const malformed = await postJson('/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(malformed.status).toBe(401);
    expect(await malformed.json()).toEqual({ error: 'Invalid email or password' });
  });

  it('successful login resets the failure counter', async () => {
    await setupUser();
    for (let i = 0; i < 4; i++) {
      const res = await postJson('/api/v1/auth/login', { email: EMAIL, password: 'wrong-password' });
      expect(res.status).toBe(401);
    }
    const ok = await postJson('/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(cookieMap(ok).get('tb_session')).toBeTruthy();
    // Without a reset these would hit the 5-failure limit and the second would be 429.
    for (let i = 0; i < 2; i++) {
      const res = await postJson('/api/v1/auth/login', { email: EMAIL, password: 'wrong-password' });
      expect(res.status).toBe(401);
    }
  });

  it('/me returns 401 without a cookie and 200 with the session email', async () => {
    const anon = await app.request('/api/v1/auth/me');
    expect(anon.status).toBe(401);
    // secureHeaders() is applied globally.
    expect(anon.headers.get('x-content-type-options')).toBe('nosniff');

    const { cookies } = await setupUser();
    const res = await app.request('/api/v1/auth/me', {
      headers: { cookie: cookieHeader(cookies) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: expect.any(Number), email: EMAIL });
  });

  it('/me returns 401 for an expired session', async () => {
    const { cookies } = await setupUser();
    const userRows = await testDb.select().from(users);
    const raw = 'expired-session-token-value-000000000000';
    await testDb.insert(sessions).values({
      userId: userRows[0].id,
      tokenHash: hashToken(raw),
      expiresAt: new Date(Date.now() - 1000),
    });
    const res = await app.request('/api/v1/auth/me', {
      headers: { cookie: `tb_session=${raw}; tb_csrf=${cookies.get('tb_csrf')}` },
    });
    expect(res.status).toBe(401);
  });

  it('mutation without x-csrf-token returns 403; with a matching header it succeeds', async () => {
    const { cookies } = await setupUser();
    const cookie = cookieHeader(cookies);
    const body = { currentPassword: PASSWORD, newPassword: 'a brand new password 123' };

    const noHeader = await postJson('/api/v1/auth/change-password', body, { cookie });
    expect(noHeader.status).toBe(403);

    const mismatched = await postJson('/api/v1/auth/change-password', body, {
      cookie,
      csrfToken: 'not-the-cookie-value',
    });
    expect(mismatched.status).toBe(403);

    const ok = await postJson('/api/v1/auth/change-password', body, {
      cookie,
      csrfToken: cookies.get('tb_csrf')!,
    });
    expect(ok.status).toBe(200);
  });

  it('change-password validates current password and new length', async () => {
    const { cookies } = await setupUser();
    const cookie = cookieHeader(cookies);
    const csrfToken = cookies.get('tb_csrf')!;

    const wrongCurrent = await postJson(
      '/api/v1/auth/change-password',
      { currentPassword: 'not the current pw', newPassword: 'a brand new password 123' },
      { cookie, csrfToken },
    );
    expect(wrongCurrent.status).toBe(401);

    const shortNew = await postJson(
      '/api/v1/auth/change-password',
      { currentPassword: PASSWORD, newPassword: 'short' },
      { cookie, csrfToken },
    );
    expect(shortNew.status).toBe(400);

    // The valid change works, and the old password no longer logs in.
    const ok = await postJson(
      '/api/v1/auth/change-password',
      { currentPassword: PASSWORD, newPassword: 'a brand new password 123' },
      { cookie, csrfToken },
    );
    expect(ok.status).toBe(200);
    const oldLogin = await postJson('/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await postJson('/api/v1/auth/login', {
      email: EMAIL,
      password: 'a brand new password 123',
    });
    expect(newLogin.status).toBe(200);
  });

  it('change-password revokes other sessions but keeps the current one', async () => {
    const { cookies: sessionACookies } = await setupUser();
    const loginB = await postJson('/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(loginB.status).toBe(200);
    const sessionBCookies = cookieMap(loginB);
    expect(await testDb.select().from(sessions)).toHaveLength(2);

    const changed = await postJson(
      '/api/v1/auth/change-password',
      { currentPassword: PASSWORD, newPassword: 'a brand new password 123' },
      { cookie: cookieHeader(sessionACookies), csrfToken: sessionACookies.get('tb_csrf')! },
    );
    expect(changed.status).toBe(200);
    expect(await testDb.select().from(sessions)).toHaveLength(1);

    const meB = await app.request('/api/v1/auth/me', {
      headers: { cookie: cookieHeader(sessionBCookies) },
    });
    expect(meB.status).toBe(401);

    const meA = await app.request('/api/v1/auth/me', {
      headers: { cookie: cookieHeader(sessionACookies) },
    });
    expect(meA.status).toBe(200);
    expect(await meA.json()).toEqual({ id: expect.any(Number), email: EMAIL });

    const oldLogin = await postJson('/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await postJson('/api/v1/auth/login', {
      email: EMAIL,
      password: 'a brand new password 123',
    });
    expect(newLogin.status).toBe(200);
  });

  it('oversized auth JSON (>64 KiB) → 413 on setup, login, and change-password', async () => {
    const big = 'x'.repeat(70 * 1024);
    const setupRes = await postJson('/api/v1/auth/setup', { email: EMAIL, password: big });
    expect(setupRes.status).toBe(413);

    const loginRes = await postJson('/api/v1/auth/login', { email: EMAIL, password: big });
    expect(loginRes.status).toBe(413);

    const { cookies } = await setupUser();
    const changeRes = await postJson(
      '/api/v1/auth/change-password',
      { currentPassword: big, newPassword: 'a brand new password 123' },
      { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! },
    );
    expect(changeRes.status).toBe(413);
  });

  it('logout deletes the session row, clears cookies, and the old cookie stops working', async () => {
    const { cookies } = await setupUser();
    const cookie = cookieHeader(cookies);
    const res = await postJson('/api/v1/auth/logout', {}, {
      cookie,
      csrfToken: cookies.get('tb_csrf')!,
    });
    expect(res.status).toBe(200);

    const lines = setCookies(res);
    expect(lines.some((l) => l.startsWith('tb_session=') && l.includes('Max-Age=0'))).toBe(true);
    expect(lines.some((l) => l.startsWith('tb_csrf=') && l.includes('Max-Age=0'))).toBe(true);
    expect(await testDb.select().from(sessions)).toHaveLength(0);

    const me = await app.request('/api/v1/auth/me', { headers: { cookie } });
    expect(me.status).toBe(401);
  });
});
