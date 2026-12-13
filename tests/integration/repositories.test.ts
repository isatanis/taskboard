import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { repositories } from '../../src/server/db/schema.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { ApiError } from '../../src/server/lib/errors.js';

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

interface Session {
  cookie: string;
  csrfToken: string;
}

async function setupSession(): Promise<Session> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! };
}

function authHeaders(session: Session): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie: session.cookie,
    'x-csrf-token': session.csrfToken,
  };
}

async function postRepo(session: Session, body: unknown): Promise<Response> {
  return app.request('/api/v1/repositories', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function patchRepo(session: Session, id: number, body: unknown): Promise<Response> {
  return app.request(`/api/v1/repositories/${id}`, {
    method: 'PATCH',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function listRepos(session: Session): Promise<Response> {
  return app.request('/api/v1/repositories', { headers: { cookie: session.cookie } });
}

async function createRepoOk(
  session: Session,
  body: Record<string, unknown> = {},
) {
  const res = await postRepo(session, { name: 'API', slug: 'api', ...body });
  expect(res.status).toBe(201);
  return res.json();
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('repositories routes + service', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('manual create with folderHint round-trips (response + DB row)', async () => {
    const session = await setupSession();
    const created = await createRepoOk(session, {
      folderHint: 'services/api',
      gitUrl: 'https://github.com/acme/api.git',
    });

    expect(created.id).toEqual(expect.any(Number));
    expect(created.name).toBe('API');
    expect(created.slug).toBe('api');
    expect(created.folderHint).toBe('services/api');
    expect(created.gitUrl).toBe('https://github.com/acme/api.git');
    expect(created.defaultBranch).toBe('main');
    expect(created.descriptionMd).toBe('');
    expect(created.githubRepoId).toBeNull();
    expect(created.githubFullName).toBeNull();
    expect(created.githubInstallationId).toBeNull();
    expect(created.createdAt).toEqual(expect.any(String));
    expect(created.updatedAt).toEqual(expect.any(String));

    const [row] = await testDb.select().from(repositories).where(eq(repositories.id, created.id));
    expect(row.folderHint).toBe('services/api');
    expect(row.slug).toBe('api');
  });

  it('create with GitHub fields round-trips', async () => {
    const session = await setupSession();
    const created = await createRepoOk(session, {
      defaultBranch: 'develop',
      descriptionMd: 'Imported repo',
      githubRepoId: 424242,
      githubFullName: 'acme/api',
      githubInstallationId: 99,
    });

    expect(created.defaultBranch).toBe('develop');
    expect(created.descriptionMd).toBe('Imported repo');
    expect(created.githubRepoId).toBe(424242);
    expect(created.githubFullName).toBe('acme/api');
    expect(created.githubInstallationId).toBe(99);

    const [row] = await testDb.select().from(repositories).where(eq(repositories.id, created.id));
    expect(row.githubRepoId).toBe(424242);
    expect(row.githubFullName).toBe('acme/api');
    expect(row.githubInstallationId).toBe(99);
  });

  it('duplicate slug returns 409 naming the slug and stores nothing new', async () => {
    const session = await setupSession();
    await createRepoOk(session);

    const dup = await postRepo(session, { name: 'Other API', slug: 'api' });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error).toContain('api');

    expect(await testDb.select().from(repositories)).toHaveLength(1);
  });

  it('duplicate githubRepoId on create returns 409 naming the id', async () => {
    const session = await setupSession();
    await createRepoOk(session, { githubRepoId: 777, githubFullName: 'acme/api' });

    const dup = await postRepo(session, {
      name: 'Web',
      slug: 'web',
      githubRepoId: 777,
      githubFullName: 'acme/api',
    });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error).toContain('777');

    expect(await testDb.select().from(repositories)).toHaveLength(1);
  });

  it('GET list returns all repositories; unauthenticated list returns 401', async () => {
    const session = await setupSession();
    const first = await createRepoOk(session);
    const second = await createRepoOk(session, {
      name: 'Web',
      slug: 'web',
      folderHint: 'apps/web',
    });

    const res = await listRepos(session);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((r: { id: number }) => r.id)).toEqual([first.id, second.id]);
    expect(body[1].folderHint).toBe('apps/web');

    const anon = await app.request('/api/v1/repositories');
    expect(anon.status).toBe(401);
  });

  it('PATCH folderHint updates and leaves other fields unchanged', async () => {
    const session = await setupSession();
    const created = await createRepoOk(session, {
      folderHint: 'old/path',
      gitUrl: 'https://github.com/acme/api.git',
      defaultBranch: 'develop',
    });

    const res = await patchRepo(session, created.id, { folderHint: 'new/path' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.folderHint).toBe('new/path');
    expect(body.name).toBe('API');
    expect(body.slug).toBe('api');
    expect(body.gitUrl).toBe('https://github.com/acme/api.git');
    expect(body.defaultBranch).toBe('develop');

    const [row] = await testDb.select().from(repositories).where(eq(repositories.id, created.id));
    expect(row.folderHint).toBe('new/path');
    expect(row.gitUrl).toBe('https://github.com/acme/api.git');
  });

  it('PATCH can clear nullable fields with null and set GitHub fields', async () => {
    const session = await setupSession();
    const created = await createRepoOk(session, { folderHint: 'services/api' });

    const res = await patchRepo(session, created.id, {
      folderHint: null,
      githubRepoId: 555,
      githubFullName: 'acme/api',
      githubInstallationId: 7,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.folderHint).toBeNull();
    expect(body.githubRepoId).toBe(555);
    expect(body.githubFullName).toBe('acme/api');
    expect(body.githubInstallationId).toBe(7);
  });

  it('PATCH slug to a duplicate returns 409; PATCH slug to a new value persists', async () => {
    const session = await setupSession();
    const first = await createRepoOk(session);
    const second = await createRepoOk(session, { name: 'Web', slug: 'web' });

    const dup = await patchRepo(session, second.id, { slug: 'api' });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error).toContain('api');

    const ok = await patchRepo(session, second.id, { slug: 'web-app' });
    expect(ok.status).toBe(200);
    expect((await ok.json()).slug).toBe('web-app');

    const [row] = await testDb
      .select()
      .from(repositories)
      .where(eq(repositories.id, first.id));
    expect(row.slug).toBe('api');
  });

  it('PATCH githubRepoId to a duplicate returns 409', async () => {
    const session = await setupSession();
    await createRepoOk(session, { githubRepoId: 111 });
    const second = await createRepoOk(session, { name: 'Web', slug: 'web' });

    const dup = await patchRepo(session, second.id, { githubRepoId: 111 });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error).toContain('111');
  });

  it('PATCH of an unknown id returns 404; invalid inputs return 400', async () => {
    const session = await setupSession();
    const created = await createRepoOk(session);

    const missing = await patchRepo(session, 999999, { folderHint: 'x' });
    expect(missing.status).toBe(404);

    for (const body of [
      { slug: 'no-name' },
      { name: 'No slug' },
      { name: 'API', slug: '  ' },
      { name: 'API', slug: 'api', githubRepoId: 0 },
      { name: 'API', slug: 'api', githubRepoId: 1.5 },
      { name: 'API', slug: 'api', githubInstallationId: -2 },
    ]) {
      const res = await postRepo(session, body);
      expect(res.status).toBe(400);
    }

    const badPatch = await patchRepo(session, created.id, { githubRepoId: 'abc' });
    expect(badPatch.status).toBe(400);

    expect(await testDb.select().from(repositories)).toHaveLength(1);
  });

  it('mutations require session + CSRF (403 without header, 401 without session)', async () => {
    const session = await setupSession();
    const body = { name: 'API', slug: 'api' };

    const noCsrf = await app.request('/api/v1/repositories', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: session.cookie },
      body: JSON.stringify(body),
    });
    expect(noCsrf.status).toBe(403);

    const noSession = await app.request('/api/v1/repositories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'tb_csrf=pair-value',
        'x-csrf-token': 'pair-value',
      },
      body: JSON.stringify(body),
    });
    expect(noSession.status).toBe(401);

    expect(await testDb.select().from(repositories)).toHaveLength(0);
  });

  it('service validates directly (ApiError 400/409/404) without the HTTP layer', async () => {
    const service = createRepositoriesService(testDb);

    await expect(service.createRepository({ name: 'API', slug: '' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(service.createRepository({ name: 'API', slug: '' })).rejects.toBeInstanceOf(
      ApiError,
    );

    const created = await service.createRepository({
      name: 'API',
      slug: 'api',
      folderHint: 'services/api',
      githubRepoId: 321,
    });
    expect(created.folderHint).toBe('services/api');
    expect(created.defaultBranch).toBe('main');
    expect(created.githubRepoId).toBe(321);
    expect(created.gitUrl).toBeNull();

    await expect(service.createRepository({ name: 'Other', slug: 'api' })).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      service.createRepository({ name: 'Other', slug: 'other', githubRepoId: 321 }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(service.updateRepository(999999, { folderHint: 'x' })).rejects.toMatchObject({
      status: 404,
    });

    const patched = await service.updateRepository(created.id, { folderHint: 'moved/api' });
    expect(patched.folderHint).toBe('moved/api');
    expect(patched.slug).toBe('api');

    expect((await service.listRepositories()).map((r) => r.id)).toEqual([created.id]);
  });
});
