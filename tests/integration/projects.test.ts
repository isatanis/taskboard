import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, asc } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { projects, repositories, projectRepositories } from '../../src/server/db/schema.js';
import { createProjectsService } from '../../src/server/services/projects.js';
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

async function postProject(session: Session, body: unknown): Promise<Response> {
  return app.request('/api/v1/projects', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function patchProject(session: Session, id: number, body: unknown): Promise<Response> {
  return app.request(`/api/v1/projects/${id}`, {
    method: 'PATCH',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function listProjects(session: Session): Promise<Response> {
  return app.request('/api/v1/projects', { headers: { cookie: session.cookie } });
}

async function createProjectOk(session: Session, body: Record<string, unknown> = {}) {
  const res = await postProject(session, {
    name: 'Infra',
    slug: 'infra',
    keyPrefix: 'IS',
    ...body,
  });
  expect(res.status).toBe(201);
  return res.json();
}

/** Repositories have no API until Task 2.2; insert rows directly. */
async function insertRepository(slug: string) {
  const [row] = await testDb
    .insert(repositories)
    .values({ name: slug, slug })
    .returning({ id: repositories.id });
  return row.id;
}

async function linkedRepositoryIds(projectId: number): Promise<number[]> {
  const rows = await testDb
    .select()
    .from(projectRepositories)
    .where(eq(projectRepositories.projectId, projectId))
    .orderBy(asc(projectRepositories.repositoryId));
  return rows.map((r) => r.repositoryId);
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('projects routes + service', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('create with a lowercase (or otherwise invalid) keyPrefix returns 400 and stores nothing', async () => {
    const session = await setupSession();
    for (const keyPrefix of ['is', 'Is', 'I', 'TOOLONG', 'I1', 'IS-1']) {
      const res = await postProject(session, { name: 'Infra', slug: 'infra', keyPrefix });
      expect(res.status).toBe(400);
    }
    expect(await testDb.select().from(projects)).toHaveLength(0);
  });

  it('create defaults onPrMerged=review and issueCounter=0', async () => {
    const session = await setupSession();
    const created = await createProjectOk(session);

    expect(created.id).toEqual(expect.any(Number));
    expect(created.name).toBe('Infra');
    expect(created.slug).toBe('infra');
    expect(created.keyPrefix).toBe('IS');
    expect(created.descriptionMd).toBe('');
    expect(created.onPrMerged).toBe('review');
    expect(created.issueCounter).toBe(0);
    expect(created.defaultRepositoryIds).toEqual([]);
    expect(created.createdAt).toEqual(expect.any(String));
    expect(created.updatedAt).toEqual(expect.any(String));
  });

  it('duplicate keyPrefix returns 409; duplicate slug returns 409', async () => {
    const session = await setupSession();
    await createProjectOk(session);

    const dupPrefix = await postProject(session, {
      name: 'Other',
      slug: 'other',
      keyPrefix: 'IS',
    });
    expect(dupPrefix.status).toBe(409);
    expect((await dupPrefix.json()).error).toContain('IS');

    const dupSlug = await postProject(session, {
      name: 'Other',
      slug: 'infra',
      keyPrefix: 'OT',
    });
    expect(dupSlug.status).toBe(409);

    expect(await testDb.select().from(projects)).toHaveLength(1);
  });

  it('GET list returns all projects; unauthenticated list returns 401', async () => {
    const session = await setupSession();
    const first = await createProjectOk(session);
    const second = await createProjectOk(session, {
      name: 'Product',
      slug: 'product',
      keyPrefix: 'PR',
      onPrMerged: 'done',
    });

    const res = await listProjects(session);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((p: { id: number }) => p.id)).toEqual([first.id, second.id]);
    expect(body[1].onPrMerged).toBe('done');
    expect(body[1].keyPrefix).toBe('PR');

    const anon = await app.request('/api/v1/projects');
    expect(anon.status).toBe(401);
  });

  it('PATCH onPrMerged=done persists', async () => {
    const session = await setupSession();
    const created = await createProjectOk(session);

    const res = await patchProject(session, created.id, { onPrMerged: 'done' });
    expect(res.status).toBe(200);
    expect((await res.json()).onPrMerged).toBe('done');

    const [row] = await testDb.select().from(projects).where(eq(projects.id, created.id));
    expect(row.onPrMerged).toBe('done');

    const list = await (await listProjects(session)).json();
    expect(list[0].onPrMerged).toBe('done');
  });

  it('PATCH attempting keyPrefix is ignored (value unchanged) while other fields apply', async () => {
    const session = await setupSession();
    const created = await createProjectOk(session);

    const res = await patchProject(session, created.id, {
      keyPrefix: 'ZZ',
      name: 'Renamed Infra',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.keyPrefix).toBe('IS');
    expect(body.name).toBe('Renamed Infra');

    const [row] = await testDb.select().from(projects).where(eq(projects.id, created.id));
    expect(row.keyPrefix).toBe('IS');
    expect(row.name).toBe('Renamed Infra');
  });

  it('create with defaultRepositoryIds links rows (deduped); PATCH replaces and can clear them', async () => {
    const session = await setupSession();
    const repoA = await insertRepository('alpha');
    const repoB = await insertRepository('beta');

    const created = await createProjectOk(session, {
      defaultRepositoryIds: [repoB, repoA, repoB],
    });
    expect(created.defaultRepositoryIds).toEqual([repoA, repoB]);
    expect(await linkedRepositoryIds(created.id)).toEqual([repoA, repoB]);

    const replaced = await patchProject(session, created.id, {
      defaultRepositoryIds: [repoB],
    });
    expect(replaced.status).toBe(200);
    expect((await replaced.json()).defaultRepositoryIds).toEqual([repoB]);
    expect(await linkedRepositoryIds(created.id)).toEqual([repoB]);

    const cleared = await patchProject(session, created.id, { defaultRepositoryIds: [] });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).defaultRepositoryIds).toEqual([]);
    expect(await linkedRepositoryIds(created.id)).toEqual([]);
  });

  it('unknown defaultRepositoryIds return 422 and the transaction stores/changes nothing', async () => {
    const session = await setupSession();
    const repoA = await insertRepository('alpha');

    const badCreate = await postProject(session, {
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
      defaultRepositoryIds: [repoA, 999999],
    });
    expect(badCreate.status).toBe(422);
    expect((await badCreate.json()).error).toContain('999999');
    expect(await testDb.select().from(projects)).toHaveLength(0);

    const created = await createProjectOk(session, { defaultRepositoryIds: [repoA] });
    const badPatch = await patchProject(session, created.id, {
      onPrMerged: 'done',
      defaultRepositoryIds: [999999],
    });
    expect(badPatch.status).toBe(422);

    const [row] = await testDb.select().from(projects).where(eq(projects.id, created.id));
    expect(row.onPrMerged).toBe('review');
    expect(await linkedRepositoryIds(created.id)).toEqual([repoA]);
  });

  it('PATCH of an unknown id returns 404; invalid onPrMerged returns 400', async () => {
    const session = await setupSession();
    const created = await createProjectOk(session);

    const missing = await patchProject(session, 999999, { onPrMerged: 'done' });
    expect(missing.status).toBe(404);

    const invalid = await patchProject(session, created.id, { onPrMerged: 'merged' });
    expect(invalid.status).toBe(400);
  });

  it('mutations require session + CSRF (403 without header, 401 without session)', async () => {
    const session = await setupSession();
    const body = { name: 'Infra', slug: 'infra', keyPrefix: 'IS' };

    const noCsrf = await app.request('/api/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: session.cookie },
      body: JSON.stringify(body),
    });
    expect(noCsrf.status).toBe(403);

    const noSession = await app.request('/api/v1/projects', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'tb_csrf=pair-value',
        'x-csrf-token': 'pair-value',
      },
      body: JSON.stringify(body),
    });
    expect(noSession.status).toBe(401);

    expect(await testDb.select().from(projects)).toHaveLength(0);
  });

  it('service validates directly (ApiError 400/409/404) without the HTTP layer', async () => {
    const service = createProjectsService(testDb);

    await expect(
      service.createProject({ name: 'Infra', slug: 'infra', keyPrefix: 'is' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.createProject({ name: 'Infra', slug: 'infra', keyPrefix: 'is' }),
    ).rejects.toBeInstanceOf(ApiError);

    const created = await service.createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    expect(created.onPrMerged).toBe('review');
    expect(created.issueCounter).toBe(0);

    await expect(
      service.createProject({ name: 'Other', slug: 'other', keyPrefix: 'IS' }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(service.updateProject(999999, { onPrMerged: 'done' })).rejects.toMatchObject({
      status: 404,
    });

    const patched = await service.updateProject(created.id, { onPrMerged: 'done' });
    expect(patched.onPrMerged).toBe('done');
    expect(patched.keyPrefix).toBe('IS');

    expect((await service.listProjects()).map((p) => p.id)).toEqual([created.id]);
  });
});
