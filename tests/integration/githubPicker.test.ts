import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { repositories } from '../../src/server/db/schema.js';
import {
  createGitHubAppClient,
  type GitHubAppClient,
  type GitHubInstallationRepository,
} from '../../src/server/github/client.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const INSTALLATION_ID = 42;

const DEFAULT_REPOS: GitHubInstallationRepository[] = [
  {
    githubRepoId: 101,
    fullName: 'acme/Api-Service',
    htmlUrl: 'https://github.com/acme/Api-Service',
    defaultBranch: 'main',
    description: 'API service',
  },
  {
    githubRepoId: 102,
    fullName: 'acme/web',
    htmlUrl: 'https://github.com/acme/web',
    defaultBranch: 'develop',
    description: null,
  },
];

interface FakeState {
  repos: GitHubInstallationRepository[];
  listCalls: number;
  listError: Error | null;
  statusError: Error | null;
}

function makeFakeClient(): { client: GitHubAppClient; state: FakeState } {
  const state: FakeState = {
    repos: DEFAULT_REPOS.map((r) => ({ ...r })),
    listCalls: 0,
    listError: null,
    statusError: null,
  };
  const client: GitHubAppClient = {
    async listInstallationRepositories() {
      state.listCalls += 1;
      if (state.listError) throw state.listError;
      return state.repos.map((r) => ({ ...r }));
    },
    async getPullRequest() {
      return {
        title: 'PR',
        state: 'open',
        branch: 'main',
        authorLogin: null,
        htmlUrl: 'https://github.com/acme/web/pull/1',
      };
    },
    async listPullRequestFiles() {
      throw new Error('not used in this test');
    },
    async createPullRequestReview() {
      throw new Error('not used in this test');
    },
    async listCheckRuns() {
      throw new Error('not used in this test');
    },
    async getCombinedStatus() {
      throw new Error('not used in this test');
    },
    async mergePullRequest() {
      throw new Error('not used in this test');
    },
    async connectionStatus() {
      if (state.statusError) throw state.statusError;
      return {
        configured: true,
        installations: [
          { id: INSTALLATION_ID, accountLogin: 'acme', accountType: 'Organization' },
        ],
      };
    },
  };
  return { client, state };
}

type App = ReturnType<typeof createApp>;
let app: App;
let fake: ReturnType<typeof makeFakeClient>;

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

async function getStatus(session: Session): Promise<Response> {
  return app.request('/api/v1/github/status', { headers: { cookie: session.cookie } });
}

async function listRepos(session: Session, installationId: number | string): Promise<Response> {
  return app.request(`/api/v1/github/installations/${installationId}/repositories`, {
    headers: { cookie: session.cookie },
  });
}

async function importRepos(session: Session, body: unknown): Promise<Response> {
  return app.request('/api/v1/github/import-repositories', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('github picker routes', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    fake = makeFakeClient();
    app = createApp({ db: testDb, githubClient: fake.client });
  });

  it('status reflects the fake client; list returns its repositories', async () => {
    const session = await setupSession();

    const status = await getStatus(session);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      configured: true,
      installations: [{ id: 42, accountLogin: 'acme', accountType: 'Organization' }],
    });

    const list = await listRepos(session, INSTALLATION_ID);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual(DEFAULT_REPOS);
  });

  it('list with a malformed installationId returns 404; anonymous calls return 401', async () => {
    const session = await setupSession();

    for (const bad of ['abc', '0', '-3', '1.5']) {
      const res = await listRepos(session, bad);
      expect(res.status).toBe(404);
    }

    const anonStatus = await app.request('/api/v1/github/status');
    expect(anonStatus.status).toBe(401);
    const anonList = await app.request(
      `/api/v1/github/installations/${INSTALLATION_ID}/repositories`,
    );
    expect(anonList.status).toBe(401);
  });

  it('import creates 2 rows with GitHub fields, fetching the client list once', async () => {
    const session = await setupSession();

    const res = await importRepos(session, {
      installationId: INSTALLATION_ID,
      githubRepoIds: [101, 102],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ created: 2, updated: 0, failed: [] });
    expect(fake.state.listCalls).toBe(1);

    const rows = await testDb.select().from(repositories).orderBy(repositories.id);
    expect(rows).toHaveLength(2);

    const [api, web] = rows;
    expect(api.name).toBe('Api-Service');
    expect(api.slug).toBe('api-service');
    expect(api.gitUrl).toBe('https://github.com/acme/Api-Service');
    expect(api.defaultBranch).toBe('main');
    expect(api.descriptionMd).toBe('API service');
    expect(api.githubRepoId).toBe(101);
    expect(api.githubFullName).toBe('acme/Api-Service');
    expect(api.githubInstallationId).toBe(42);

    expect(web.name).toBe('web');
    expect(web.slug).toBe('web');
    expect(web.gitUrl).toBe('https://github.com/acme/web');
    expect(web.defaultBranch).toBe('develop');
    expect(web.descriptionMd).toBe('');
    expect(web.githubRepoId).toBe(102);
    expect(web.githubFullName).toBe('acme/web');
    expect(web.githubInstallationId).toBe(42);
  });

  it('re-import updates the existing row in place (count still 2, updated=1)', async () => {
    const session = await setupSession();
    await importRepos(session, { installationId: INSTALLATION_ID, githubRepoIds: [101, 102] });
    const [before] = await testDb
      .select()
      .from(repositories)
      .where(eq(repositories.githubRepoId, 101));

    fake.state.repos = fake.state.repos.map((r) =>
      r.githubRepoId === 101
        ? { ...r, defaultBranch: 'release', description: 'API service v2' }
        : r,
    );

    const res = await importRepos(session, {
      installationId: INSTALLATION_ID,
      githubRepoIds: [101],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ created: 0, updated: 1, failed: [] });

    const rows = await testDb.select().from(repositories);
    expect(rows).toHaveLength(2);
    const [after] = rows.filter((r) => r.githubRepoId === 101);
    expect(after.id).toBe(before.id);
    expect(after.defaultBranch).toBe('release');
    expect(after.descriptionMd).toBe('API service v2');
    expect(after.slug).toBe('api-service');
  });

  it('slug collision with a manual row fails only that item; others still import', async () => {
    const session = await setupSession();
    const manual = await app.request('/api/v1/repositories', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ name: 'Web manual', slug: 'web' }),
    });
    expect(manual.status).toBe(201);
    const manualBody = await manual.json();

    const res = await importRepos(session, {
      installationId: INSTALLATION_ID,
      githubRepoIds: [101, 102],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(1);
    expect(body.updated).toBe(0);
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0].githubRepoId).toBe(102);
    expect(body.failed[0].error).toContain('web');

    const rows = await testDb.select().from(repositories).orderBy(repositories.id);
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe(manualBody.id);
    expect(rows[0].githubRepoId).toBeNull();
    expect(rows[0].name).toBe('Web manual');
    expect(rows[1].githubRepoId).toBe(101);
  });

  it('unknown githubRepoId fails that item only', async () => {
    const session = await setupSession();

    const res = await importRepos(session, {
      installationId: INSTALLATION_ID,
      githubRepoIds: [101, 999],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(1);
    expect(body.updated).toBe(0);
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0].githubRepoId).toBe(999);
    expect(body.failed[0].error).toContain('999');

    expect(await testDb.select().from(repositories)).toHaveLength(1);
  });

  it('unconfigured client: status says unconfigured, list/import return 503', async () => {
    app = createApp({ db: testDb, githubClient: createGitHubAppClient(null) });
    const session = await setupSession();

    const status = await getStatus(session);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ configured: false, installations: [] });

    const list = await listRepos(session, INSTALLATION_ID);
    expect(list.status).toBe(503);

    const imp = await importRepos(session, {
      installationId: INSTALLATION_ID,
      githubRepoIds: [101],
    });
    expect(imp.status).toBe(503);

    expect(await testDb.select().from(repositories)).toHaveLength(0);
  });

  it('raw GitHub client errors map to a generic 502 without leaking details', async () => {
    const session = await setupSession();
    const raw = new Error('Request failed secret-token-xyz');
    Object.assign(raw, { response: { headers: { authorization: 'Bearer abc' } } });

    fake.state.statusError = raw;
    fake.state.listError = raw;

    const status = await getStatus(session);
    expect(status.status).toBe(502);
    const statusText = await status.text();
    expect(JSON.parse(statusText)).toEqual({ error: 'GitHub request failed' });
    expect(statusText).not.toContain('secret-token-xyz');

    const list = await listRepos(session, INSTALLATION_ID);
    expect(list.status).toBe(502);
    const listText = await list.text();
    expect(JSON.parse(listText)).toEqual({ error: 'GitHub request failed' });
    expect(listText).not.toContain('secret-token-xyz');

    const imp = await importRepos(session, {
      installationId: INSTALLATION_ID,
      githubRepoIds: [101],
    });
    expect(imp.status).toBe(502);
    const impText = await imp.text();
    expect(JSON.parse(impText)).toEqual({ error: 'GitHub request failed' });
    expect(impText).not.toContain('secret-token-xyz');

    expect(await testDb.select().from(repositories)).toHaveLength(0);
  });

  it('import requires session + CSRF; malformed bodies return 400', async () => {
    const session = await setupSession();
    const body = { installationId: INSTALLATION_ID, githubRepoIds: [101] };

    const noCsrf = await app.request('/api/v1/github/import-repositories', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: session.cookie },
      body: JSON.stringify(body),
    });
    expect(noCsrf.status).toBe(403);

    const noSession = await app.request('/api/v1/github/import-repositories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'tb_csrf=pair-value',
        'x-csrf-token': 'pair-value',
      },
      body: JSON.stringify(body),
    });
    expect(noSession.status).toBe(401);

    for (const bad of [
      {},
      { installationId: INSTALLATION_ID },
      { githubRepoIds: [101] },
      { installationId: 0, githubRepoIds: [101] },
      { installationId: -1, githubRepoIds: [101] },
      { installationId: 1.5, githubRepoIds: [101] },
      { installationId: INSTALLATION_ID, githubRepoIds: '101' },
      { installationId: INSTALLATION_ID, githubRepoIds: [0] },
      { installationId: INSTALLATION_ID, githubRepoIds: [-2] },
      { installationId: INSTALLATION_ID, githubRepoIds: [1.5] },
    ]) {
      const res = await importRepos(session, bad);
      expect(res.status).toBe(400);
    }

    expect(await testDb.select().from(repositories)).toHaveLength(0);
  });
});
