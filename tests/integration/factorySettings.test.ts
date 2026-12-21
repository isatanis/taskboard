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
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createSkillPacksService } from '../../src/server/services/skillPacks.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { ApiError } from '../../src/server/lib/errors.js';
import { issueResponseSchema, type WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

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

  it('stores a workspace skill selection and rejects a token write', async () => {
    const project = await seedProject();
    const token = await seedToken();
    const skillPacks = createSkillPacksService(testDb);
    const factoryProfiles = createFactoryProfilesService(testDb);

    const pack = await skillPacks.register({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    const profile = await factoryProfiles.upsert(project.id, {
      skillPackId: pack.id,
      skillPinSha: pack.pinSha,
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      roleSkillIds: {
        implementer: ['pre-pr-gate', 'own-pr-shepherd'],
        reviewer: ['team-pr-review'],
        qa: ['post-deploy-qa'],
      },
      cycleCap: 5,
    });
    expect(profile.roleSkillIds.reviewer).toEqual(['team-pr-review']);
    expect(profile.cycleCap).toBe(5);
    expect(profile.skillPackId).toBe(pack.id);
    expect(profile.skillPinSha).toBe(pack.pinSha);

    // CSRF is checked before requireSession. Supply the CSRF pair without
    // a session cookie so a Bearer token still reaches the session guard.
    const tokenRes = await app.request(`/api/v1/work/projects/${project.id}/factory-profile`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token.plaintext}`,
        'content-type': 'application/json',
        cookie: `tb_csrf=${session.csrf}`,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({
        skillPackId: pack.id,
        skillPinSha: pack.pinSha,
        roleSkillIds: {
          implementer: ['pre-pr-gate'],
          reviewer: ['team-pr-review'],
          qa: [],
        },
      }),
    });
    expect(tokenRes.status).toBe(401);

    const tokenPost = await app.request('/api/v1/work/skill-packs', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.plaintext}`,
        'content-type': 'application/json',
        cookie: `tb_csrf=${session.csrf}`,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({
        name: 'other-skills',
        gitUrl: 'git@github.com:isatanis/other-skills.git',
        pinSha: 'c'.repeat(40),
      }),
    });
    expect(tokenPost.status).toBe(401);
  });

  it('lets the owner register and list skill packs and upsert a factory profile over session+CSRF', async () => {
    const project = await seedProject();

    const missing = await req('GET', `/api/v1/work/projects/${project.id}/factory-profile`);
    expect(missing.status).toBe(404);

    const created = await req('POST', '/api/v1/work/skill-packs', {
      name: 'agent-skills',
      gitUrl: 'git@github.com:isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    expect(created.status).toBe(201);
    expect(created.body.name).toBe('agent-skills');
    expect(created.body.gitUrl).toBe('git@github.com:isatanis/agent-skills.git');
    expect(created.body.pinSha).toBe('b'.repeat(40));
    expect(typeof created.body.createdAt).toBe('string');
    expect(typeof created.body.updatedAt).toBe('string');

    const listed = await req('GET', '/api/v1/work/skill-packs');
    expect(listed.status).toBe(200);
    expect(listed.body).toHaveLength(1);
    expect(listed.body[0].id).toBe(created.body.id);

    const put = await req('PUT', `/api/v1/work/projects/${project.id}/factory-profile`, {
      skillPackId: created.body.id,
      skillPinSha: created.body.pinSha,
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      roleSkillIds: {
        implementer: ['pre-pr-gate', 'own-pr-shepherd'],
        reviewer: ['team-pr-review'],
        qa: ['post-deploy-qa'],
      },
      cycleCap: 5,
      autoMerge: false,
      qaProfile: {
        healthUrl: 'https://app.example.com/healthz',
        appUrl: 'https://app.example.com',
        notes: 'demo user',
      },
    });
    expect(put.status).toBe(200);
    expect(put.body.projectId).toBe(project.id);
    expect(put.body.roleSkillIds.reviewer).toEqual(['team-pr-review']);
    expect(put.body.cycleCap).toBe(5);
    expect(put.body.defaultStartMode).toBe('autonomous');
    expect(put.body.autoMerge).toBe(false);
    expect(put.body.qaProfile).toEqual({
      healthUrl: 'https://app.example.com/healthz',
      appUrl: 'https://app.example.com',
      deployTimeoutMs: 900_000,
      notes: 'demo user',
    });
    const badQa = await req('PUT', `/api/v1/work/projects/${project.id}/factory-profile`, {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      qaProfile: { command: 'npm test' },
    });
    expect(badQa.status).toBe(400);
    const badTimeout = await req('PUT', `/api/v1/work/projects/${project.id}/factory-profile`, {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      qaProfile: {
        healthUrl: 'https://app.example.com/healthz',
        appUrl: 'https://app.example.com',
        deployTimeoutMs: 1000,
      },
    });
    expect(badTimeout.status).toBe(400);
    expect(put.body.requiresIndependentReview).toBe(true);

    const got = await req('GET', `/api/v1/work/projects/${project.id}/factory-profile`);
    expect(got.status).toBe(200);
    expect(got.body.skillPackId).toBe(created.body.id);
    expect(got.body.alwaysOnRulePath).toBe('skills/agent-onboard/agent-autonomy.md');
    expect(got.body.autoMerge).toBe(false);

    const noCsrf = await req(
      'POST',
      '/api/v1/work/skill-packs',
      {
        name: 'blocked',
        gitUrl: 'https://github.com/isatanis/blocked.git',
        pinSha: 'd'.repeat(40),
      },
      { csrf: false },
    );
    expect(noCsrf.status).toBe(403);

    const unauth = await req(
      'PUT',
      `/api/v1/work/projects/${project.id}/factory-profile`,
      { roleSkillIds: { implementer: [], reviewer: [], qa: [] } },
      { auth: false, csrf: false },
    );
    expect([401, 403]).toContain(unauth.status);
  });

  it('persists an exact reviewModelPolicy, refuses non-exact modes, keeps it when omitted, and clears it with null', async () => {
    const project = await seedProject();
    const path = `/api/v1/work/projects/${project.id}/factory-profile`;
    const roleSkillIds = { implementer: [], reviewer: [], qa: [] };
    const exact = {
      mode: 'exact',
      profileId: 'claude-opus',
      provider: 'anthropic',
      model: 'claude-opus-5',
    };

    const saved = await req('PUT', path, { roleSkillIds, reviewModelPolicy: exact });
    expect(saved.status).toBe(200);
    expect(saved.body.reviewModelPolicy).toMatchObject(exact);

    const inherit = await req('PUT', path, {
      roleSkillIds,
      reviewModelPolicy: { mode: 'inherit', parent: 'claude-opus' },
    });
    expect(inherit.status).toBe(400);
    expect(inherit.body.error).toMatch(/exact/i);
    const allowed = await req('PUT', path, {
      roleSkillIds,
      reviewModelPolicy: { mode: 'allowed', profileIds: ['claude-opus'] },
    });
    expect(allowed.status).toBe(400);

    const kept = await req('PUT', path, { roleSkillIds });
    expect(kept.status).toBe(200);
    expect(kept.body.reviewModelPolicy).toMatchObject(exact);

    const cleared = await req('PUT', path, { roleSkillIds, reviewModelPolicy: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.reviewModelPolicy).toBeNull();
    const got = await req('GET', path);
    expect(got.body.reviewModelPolicy).toBeNull();
  });

  it('validates pin SHA and git URL, refuses a mismatched pin unless the pack pin is updated, and 404s unknown projects', async () => {
    const project = await seedProject();
    const skillPacks = createSkillPacksService(testDb);
    const factoryProfiles = createFactoryProfilesService(testDb);

    await expectApiError(
      skillPacks.register({
        name: 'bad-sha',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'B'.repeat(40),
      }),
      400,
    );
    await expectApiError(
      skillPacks.register({
        name: 'short-sha',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'b'.repeat(39),
      }),
      400,
    );
    await expectApiError(
      skillPacks.register({
        name: 'http-url',
        gitUrl: 'http://github.com/isatanis/agent-skills.git',
        pinSha: 'b'.repeat(40),
      }),
      400,
    );

    const pack = await skillPacks.register({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });

    const mismatched = await expectApiError(
      factoryProfiles.upsert(project.id, {
        skillPackId: pack.id,
        skillPinSha: 'c'.repeat(40),
        roleSkillIds: {
          implementer: ['pre-pr-gate'],
          reviewer: ['team-pr-review'],
          qa: [],
        },
      }),
      422,
    );
    expect(mismatched.message).toMatch(/pin/i);

    await expectApiError(
      factoryProfiles.upsert(project.id, {
        skillPackId: pack.id,
        skillPinSha: null,
        roleSkillIds: {
          implementer: ['pre-pr-gate'],
          reviewer: ['team-pr-review'],
          qa: [],
        },
      }),
      422,
    );

    await expectApiError(
      skillPacks.register({
        name: 'hostless-https',
        gitUrl: 'https://',
        pinSha: 'b'.repeat(40),
      }),
      400,
    );
    await expectApiError(
      skillPacks.register({
        name: 'hostless-git',
        gitUrl: 'git@',
        pinSha: 'b'.repeat(40),
      }),
      400,
    );

    await expectApiError(
      factoryProfiles.upsert(project.id, {
        skillPackId: pack.id,
        updatePackPin: true,
        roleSkillIds: {
          implementer: ['pre-pr-gate'],
          reviewer: ['team-pr-review'],
          qa: [],
        },
      }),
      422,
    );
    await expectApiError(
      factoryProfiles.upsert(project.id, {
        skillPackId: pack.id,
        skillPinSha: pack.pinSha,
        updatePackPin: true,
        roleSkillIds: {
          implementer: ['pre-pr-gate'],
          reviewer: ['team-pr-review'],
          qa: [],
        },
      }),
      422,
    );

    const updated = await factoryProfiles.upsert(project.id, {
      skillPackId: pack.id,
      skillPinSha: 'c'.repeat(40),
      updatePackPin: true,
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: ['team-pr-review'],
        qa: [],
      },
    });
    expect(updated.skillPinSha).toBe('c'.repeat(40));
    const [listed] = await skillPacks.list();
    expect(listed!.pinSha).toBe('c'.repeat(40));

    const defaults = await factoryProfiles.upsert(project.id, {
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: ['team-pr-review'],
        qa: [],
      },
    });
    expect(defaults.cycleCap).toBe(5);

    const unknownProject = await expectApiError(
      factoryProfiles.upsert(999999, {
        roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      }),
      404,
    );
    expect(unknownProject.message).toMatch(/Project 999999/);

    const unknownPack = await expectApiError(
      factoryProfiles.upsert(project.id, {
        skillPackId: 999999,
        roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      }),
      422,
    );
    expect(unknownPack.message).toMatch(/Unknown skill pack id/);

    const unknownGet = await req('GET', '/api/v1/work/projects/999999/factory-profile');
    expect(unknownGet.status).toBe(404);

    const badId = await req('PUT', '/api/v1/work/projects/nope/factory-profile', {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
    });
    expect(badId.status).toBe(404);
  });

  it('defaults new issues to autonomous and snapshots factory settings at approval', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const issues = createIssuesService(testDb);
    const workOrdersSvc = createWorkOrdersService(testDb);
    const [owner] = await testDb.select().from(users);
    const ownerKey = `user:${owner!.id}`;
    const baseSnapshot = implementSnapshot(repo.id);

    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Factory start',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    expect(issue.startMode).toBe('autonomous');
    // Autonomous issues still need today's owner approval in this slice.
    expect(issue.status).toBe('backlog');
    const live = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issue.id));
    expect(live).toEqual([]);

    const rest = await req('POST', '/api/v1/issues', {
      projectId: project.id,
      title: 'REST factory start',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    expect(rest.status).toBe(201);
    expect(issueResponseSchema.parse(rest.body).startMode).toBe('autonomous');

    const gated = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Human gated',
      startMode: 'human_gated',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    const order = await workOrdersSvc.approve(
      gated.id,
      gated.scopeVersion,
      baseSnapshot,
      ownerKey,
      randomUUID(),
    );
    expect(order.snapshot.startMode).toBe('human_gated');
    expect(order.snapshot.factoryCycleCap).toBe(5);
  });

  it('uses the factory profile defaultStartMode when create omits startMode', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const issues = createIssuesService(testDb);
    const factoryProfiles = createFactoryProfilesService(testDb);

    await factoryProfiles.upsert(project.id, {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      defaultStartMode: 'human_gated',
    });

    const omitted = await issues.createIssue({
      projectId: project.id,
      title: 'Profile default',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    expect(omitted.startMode).toBe('human_gated');

    const rest = await req('POST', '/api/v1/issues', {
      projectId: project.id,
      title: 'REST profile default',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    expect(rest.status).toBe(201);
    expect(issueResponseSchema.parse(rest.body).startMode).toBe('human_gated');

    const explicit = await issues.createIssue({
      projectId: project.id,
      title: 'Explicit autonomous',
      startMode: 'autonomous',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    expect(explicit.startMode).toBe('autonomous');
  });

  it('does not rewrite a live work-order snapshot when the factory profile changes', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const issues = createIssuesService(testDb);
    const workOrdersSvc = createWorkOrdersService(testDb);
    const skillPacks = createSkillPacksService(testDb);
    const factoryProfiles = createFactoryProfilesService(testDb);
    const [owner] = await testDb.select().from(users);
    const ownerKey = `user:${owner!.id}`;

    const pack = await skillPacks.register({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    await factoryProfiles.upsert(project.id, {
      skillPackId: pack.id,
      skillPinSha: pack.pinSha,
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: ['team-pr-review'],
        qa: ['post-deploy-qa'],
      },
      cycleCap: 5,
    });

    const gated = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Pinned factory work',
      startMode: 'human_gated',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    const order = await workOrdersSvc.approve(
      gated.id,
      gated.scopeVersion,
      implementSnapshot(repo.id),
      ownerKey,
      randomUUID(),
    );
    expect(order.snapshot.skillPin).toEqual({ packId: pack.id, sha: 'b'.repeat(40) });
    expect(order.snapshot.startMode).toBe('human_gated');
    expect(order.snapshot.factoryCycleCap).toBe(5);
    expect(order.snapshot.roleSkillIds).toEqual({
      implementer: ['pre-pr-gate'],
      reviewer: ['team-pr-review'],
      qa: ['post-deploy-qa'],
    });
    const frozen = structuredClone(order.snapshot);

    await factoryProfiles.upsert(project.id, {
      skillPackId: pack.id,
      skillPinSha: 'c'.repeat(40),
      updatePackPin: true,
      roleSkillIds: {
        implementer: ['own-pr-shepherd'],
        reviewer: [],
        qa: [],
      },
      cycleCap: 8,
    });

    const [again] = await testDb.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(again!.snapshot).toEqual(frozen);
    expect(again!.snapshot.skillPin).toEqual({ packId: pack.id, sha: 'b'.repeat(40) });
    expect(again!.snapshot.factoryCycleCap).toBe(5);
  });
});
