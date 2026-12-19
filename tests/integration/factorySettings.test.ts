import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  apiTokens,
  issues as issuesTable,
  projects,
  repositories,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };

function cookieMap(res: Response): Map<string, string> {
  const combined = res.headers.get('set-cookie') ?? '';
  const map = new Map<string, string>();
  for (const line of combined.split(/,(?=[^;]+?=)/)) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
  return map;
}

async function setupSession(): Promise<void> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  session = {
    cookie: `tb_session=${cookies.get('tb_session')}; tb_csrf=${cookies.get('tb_csrf')}`,
    csrf: cookies.get('tb_csrf')!,
  };
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  opts: { csrf?: boolean; auth?: boolean } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.cookie = session.cookie;
  if (opts.csrf !== false && method !== 'GET') headers['x-csrf-token'] = session.csrf;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function seedProject(keyPrefix = 'IS') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: keyPrefix.toLowerCase(),
      keyPrefix,
      executionMode: 'managed',
    })
    .returning();
  return project!;
}

async function seedRepo(slug = 'repo-a') {
  const [repo] = await testDb
    .insert(repositories)
    .values({
      name: 'Repo A',
      slug,
      githubFullName: 'owner/repo-a',
      githubRepoId: 111_001,
      defaultBranch: 'main',
    })
    .returning();
  return repo!;
}

async function seedToken(name = 'agent-token') {
  const plaintext = `tb_${randomUUID()}`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name, tokenHash: hashToken(plaintext) })
    .returning();
  return { ...token!, plaintext };
}

function implementSnapshot(
  repoId: number,
  overrides: Partial<WorkOrderSnapshot> = {},
): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: 'Because it matters',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: repoId }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...overrides,
  };
}

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

describe.skipIf(!url)('factory settings: owner agent updates', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await setupSession();
  });

  it('lets the owner change model and effort, and refuses a token', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const token = await seedToken();
    const agents = createAgentsService(testDb);
    const agent = await agents.registerAgent({
      tokenId: token.id,
      displayName: 'implementer',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      modelProfile: {
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        allowedKinds: ['implement'],
      },
    });

    const updated = await agents.updateAgent(agent.id, {
      factoryRole: 'implementer',
      modelProfile: {
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
        allowedKinds: ['implement'],
      },
    });
    expect(updated.modelProfile?.model).toBe('claude-opus-4-6');
    expect(updated.modelProfileRevision).toBe(2);

    // CSRF is checked before requireSession. Supply the CSRF pair without
    // a session cookie so a Bearer token still reaches the session guard.
    const tokenRes = await app.request(`/api/v1/work/agents/${agent.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token.plaintext}`,
        'content-type': 'application/json',
        cookie: `tb_csrf=${session.csrf}`,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ capacity: 3 }),
    });
    expect(tokenRes.status).toBe(401);
  });

  it('lets the owner PATCH agent settings over session+CSRF and keeps other labels', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const token = await seedToken();
    const agents = createAgentsService(testDb);
    const agent = await agents.registerAgent({
      tokenId: token.id,
      displayName: 'implementer',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: ['git'],
      modelProfile: {
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        allowedKinds: ['implement'],
      },
    });
    expect(agent.capabilityLabels).toEqual(['git', 'model-profile:impl-1']);
    expect(agent.modelProfileRevision).toBe(1);

    const patched = await req('PATCH', `/api/v1/work/agents/${agent.id}`, {
      factoryRole: 'implementer',
      modelProfile: {
        profileId: 'impl-2',
        provider: 'anthropic',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
        allowedKinds: ['implement'],
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.factoryRole).toBe('implementer');
    expect(patched.body.modelProfile.model).toBe('claude-opus-4-6');
    expect(patched.body.modelProfile.profileId).toBe('impl-2');
    expect(patched.body.modelProfileRevision).toBe(2);
    expect(patched.body.capabilityLabels).toEqual(['git', 'model-profile:impl-2']);
    expect(patched.body.tokenName).toBe(token.name);
    expect(patched.body.tokenRevoked).toBe(false);

    const noCsrf = await req(
      'PATCH',
      `/api/v1/work/agents/${agent.id}`,
      { capacity: 2 },
      { csrf: false },
    );
    expect(noCsrf.status).toBe(403);

    const unauth = await req(
      'PATCH',
      `/api/v1/work/agents/${agent.id}`,
      { capacity: 2 },
      { auth: false, csrf: false },
    );
    expect([401, 403]).toContain(unauth.status);
  });

  it('does not bump revision when the stored profile is unchanged', async () => {
    const project = await seedProject();
    const token = await seedToken();
    const agents = createAgentsService(testDb);
    const profile = {
      profileId: 'impl-1',
      provider: 'anthropic' as const,
      model: 'claude-sonnet-4-5',
      allowedKinds: ['implement' as const],
    };
    const agent = await agents.registerAgent({
      tokenId: token.id,
      displayName: 'implementer',
      kind: 'runner',
      allowedProjectIds: [project.id],
      modelProfile: profile,
    });

    const updated = await agents.updateAgent(agent.id, {
      displayName: 'implementer-2',
      factoryRole: 'implementer',
      modelProfile: profile,
    });
    expect(updated.displayName).toBe('implementer-2');
    expect(updated.factoryRole).toBe('implementer');
    expect(updated.modelProfileRevision).toBe(1);
    expect(updated.capabilityLabels).toContain('model-profile:impl-1');
  });

  it('validates allowlist ids and refuses unknown agents', async () => {
    const project = await seedProject();
    const token = await seedToken();
    const agents = createAgentsService(testDb);
    const agent = await agents.registerAgent({
      tokenId: token.id,
      displayName: 'implementer',
      kind: 'runner',
      allowedProjectIds: [project.id],
    });

    const unknownProject = await expectApiError(
      agents.updateAgent(agent.id, { allowedProjectIds: [999999] }),
      422,
    );
    expect(unknownProject.message).toMatch(/Unknown project id/);

    const unknownRepo = await expectApiError(
      agents.updateAgent(agent.id, { allowedRepositoryIds: [999999] }),
      422,
    );
    expect(unknownRepo.message).toMatch(/Unknown repository id/);

    const missing = await expectApiError(agents.updateAgent(999999, { capacity: 2 }), 404);
    expect(missing.message).toMatch(/Unknown agent 999999/);

    const badId = await req('PATCH', '/api/v1/work/agents/nope', { capacity: 2 });
    expect(badId.status).toBe(400);
  });

  it('does not rewrite a live work-order snapshot when the agent profile changes', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const token = await seedToken();
    const agents = createAgentsService(testDb);
    const agent = await agents.registerAgent({
      tokenId: token.id,
      displayName: 'implementer',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      modelProfile: {
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        allowedKinds: ['implement'],
      },
    });

    const [issue] = await testDb
      .insert(issuesTable)
      .values({ projectId: project.id, key: 'IS-1', title: 'Live work' })
      .returning();
    const snapshot = implementSnapshot(repo.id, {
      modelPolicy: {
        mode: 'exact',
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      },
    });
    const [order] = await testDb
      .insert(workOrders)
      .values({
        issueId: issue!.id,
        kind: 'implement',
        scopeVersion: 1,
        state: 'queued',
        snapshot,
      })
      .returning();

    await agents.updateAgent(agent.id, {
      modelProfile: {
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
        allowedKinds: ['implement'],
      },
    });

    const [again] = await testDb
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, order!.id));
    expect(again!.snapshot).toEqual(snapshot);
    expect(again!.snapshot.modelPolicy).toEqual({
      mode: 'exact',
      profileId: 'impl-1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
    });
  });
});
