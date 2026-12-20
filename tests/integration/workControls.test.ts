import { createHmac, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  agentRuns,
  apiTokens,
  comments,
  issues as issuesTable,
  projectRepositories,
  projects,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { withReceipt } from '../../src/server/services/workReceipts.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';
const HEAD_A = 'a'.repeat(40);
const MERGE_COMMIT = 'e'.repeat(40);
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

async function seedProject(
  mode: 'legacy' | 'managed' | 'paused' = 'managed',
  onPrMerged: 'none' | 'review' | 'done' = 'review',
  keyPrefix = 'IS',
) {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: keyPrefix.toLowerCase(),
      keyPrefix,
      executionMode: mode,
      onPrMerged,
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

async function seedUser() {
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  return user!;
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

function researchSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Investigate options',
    description: '',
    criteria: [{ id: 'c1', text: 'Report written' }],
    allowedRepositoryIds: [],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...overrides,
  };
}

async function sign(raw: string): Promise<string> {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

async function mergeRepoA(repo: typeof repositories.$inferSelect, issueKey: string, headSha = HEAD_A) {
  const payload = {
    action: 'closed',
    repository: { id: repo.githubRepoId, full_name: repo.githubFullName },
    pull_request: {
      number: 7,
      title: `Fixes ${issueKey}`,
      body: `Fixes ${issueKey}.`,
      html_url: `https://github.com/${repo.githubFullName}/pull/7`,
      state: 'closed',
      merged: true,
      merge_commit_sha: MERGE_COMMIT,
      head: { ref: `${issueKey}-fix`, sha: headSha },
      user: { login: 'dev' },
    },
  };
  const raw = JSON.stringify(payload);
  const res = await app.request('/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-hub-signature-256': await sign(raw),
    },
    body: raw,
  });
  expect(res.status).toBe(200);
}

interface SubmittedSetup {
  project: typeof projects.$inferSelect;
  repo: typeof repositories.$inferSelect;
  issue: typeof issuesTable.$inferSelect;
  order: Awaited<ReturnType<ReturnType<typeof createWorkOrdersService>['approve']>>;
  deliveryId: number;
}

/** Seed a managed implement order with one submitted PR delivery (run ended). */
async function seedSubmitted(opts: {
  checkResult?: 'pass' | 'fail';
  requiresHumanReview?: boolean;
} = {}): Promise<SubmittedSetup> {
  const project = await seedProject('managed', 'done');
  const repo = await seedRepo();
  const issuesSvc = createIssuesService(testDb);
  const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Managed task' });
  const user = await seedUser();
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    implementSnapshot(repo.id, { requiresHumanReview: opts.requiresHumanReview ?? true }),
    `user:${user.id}`,
    randomUUID(),
  );
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: 'agent-token', tokenHash: hashToken(`tb_${randomUUID()}`) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Agent',
    kind: 'interactive',
    capacity: 1,
    allowedProjectIds: [project.id],
    allowedRepositoryIds: [repo.id],
    capabilityLabels: [],
  });
  const [run] = await testDb
    .insert(agentRuns)
    .values({
      orderId: order.id,
      issueId: issue.id,
      agentId: agent.id,
      ownerTokenId: token!.id,
      attempt: 1,
      state: 'running',
      agentDisplayName: 'Agent',
      expiresAt: new Date(Date.now() + 60 * 60_000),
    })
    .returning();
  await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
  await testDb
    .update(issuesTable)
    .set({ status: 'in_progress' })
    .where(eq(issuesTable.id, issue.id));
  const submitted = await createDeliveriesService(testDb).submit(
    { tokenId: token!.id, tokenName: token!.name },
    { runId: run!.id, requestId: randomUUID() },
    {
      summary: 'Shipped',
      checks: [{ criterionId: 'c1', result: opts.checkResult ?? 'pass', evidence: 'e1' }],
      artifacts: [
        {
          role: 'patch',
          kind: 'pr',
          value: 'https://github.com/owner/repo-a/pull/7',
          repositoryId: repo.id,
          headSha: HEAD_A,
        },
      ],
    },
  );
  return { project, repo, issue, order, deliveryId: submitted.deliveryId };
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row!;
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row!;
}

describe.skipIf(!url)('work controls: mode switch, approval, delivery decisions (4C)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
    await setupSession();
  });

  it('requires session and CSRF for work mutations', async () => {
    const project = await seedProject('legacy');
    const unauth = await req('GET', '/api/v1/work/agents', undefined, { auth: false });
    expect(unauth.status).toBe(401);
    const noCsrf = await req(
      'POST',
      `/api/v1/work/projects/${project.id}/mode`,
      { mode: 'managed', confirm: true, requestId: randomUUID() },
      { csrf: false },
    );
    expect(noCsrf.status).toBe(403);
  });

  it('mode switch refuses a nonempty legacy queue, requires confirmation, and never returns to legacy', async () => {
    const project = await seedProject('legacy');
    const issuesSvc = createIssuesService(testDb);
    const busy = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'In flight',
      assigneeKind: 'agent',
    });
    await testDb
      .update(issuesTable)
      .set({ status: 'in_progress' })
      .where(eq(issuesTable.id, busy.id));

    const blocked = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'managed',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/in_progress|legacy queue/i);

    await testDb
      .update(issuesTable)
      .set({ status: 'backlog', assigneeKind: 'unassigned' })
      .where(eq(issuesTable.id, busy.id));

    const unconfirmed = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'managed',
      confirm: false,
      requestId: randomUUID(),
    });
    expect(unconfirmed.status).toBeGreaterThanOrEqual(400);

    const switched = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'managed',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(switched.status).toBe(200);
    expect(switched.body.executionMode).toBe('managed');

    const backToLegacy = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'legacy',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(backToLegacy.status).toBe(409);
    expect(backToLegacy.body.error).toMatch(/legacy/i);

    const paused = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'paused',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(paused.status).toBe(200);
    expect(paused.body.executionMode).toBe('paused');

    const resumed = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'managed',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(resumed.status).toBe(200);
    expect(resumed.body.executionMode).toBe('managed');

    const missing = await req('POST', `/api/v1/work/projects/999999/mode`, {
      mode: 'managed',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(missing.status).toBe(404);
  });

  it('mode switch refuses queued agent work in a legacy project', async () => {
    const project = await seedProject('legacy', 'review', 'QA');
    const issuesSvc = createIssuesService(testDb);
    await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Queued for agent',
      assigneeKind: 'agent',
    });
    await testDb.update(issuesTable).set({ status: 'todo' });
    const refused = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'managed',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/agent|queue/i);
  });

  it('approval via REST conflicts on stale scope and stamps onPrMerged from the project', async () => {
    const project = await seedProject('managed', 'review');
    const repo = await seedRepo();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Approve me',
    });
    const stale = await req('POST', `/api/v1/work/issues/${issue.id}/approve`, {
      requestId: randomUUID(),
      expectedScopeVersion: 999,
      kind: 'implement',
      snapshot: implementSnapshot(repo.id, { onPrMerged: 'done' }),
    });
    expect(stale.status).toBe(409);

    const ok = await req('POST', `/api/v1/work/issues/${issue.id}/approve`, {
      requestId: randomUUID(),
      expectedScopeVersion: issue.scopeVersion,
      kind: 'implement',
      // Caller claims `done`; the server must stamp the project's `review`.
      snapshot: implementSnapshot(repo.id, { onPrMerged: 'done' }),
    });
    expect(ok.status).toBe(201);
    expect(ok.body.state).toBe('queued');
    expect(ok.body.snapshot.onPrMerged).toBe('review');

    const view = await req('GET', `/api/v1/work/issues/${issue.id}`);
    expect(view.status).toBe(200);
    expect(view.body.currentOrder.id).toBe(ok.body.id);
    expect(view.body.issue.scopeVersion).toBe(issue.scopeVersion);
    expect(view.body.availableActions).toEqual(
      expect.arrayContaining(['stop', 'cancel', 'supersede']),
    );
    expect(view.body.availableActions).not.toContain('approve');
  });

  it('approves from the issue when snapshot is omitted', async () => {
    const project = await seedProject('managed', 'review');
    const repo = await seedRepo();
    await testDb.insert(projectRepositories).values({
      projectId: project.id,
      repositoryId: repo.id,
    });
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Add markdown editor',
      descriptionMd: 'Need a real editor.',
      acceptanceCriteriaMd: 'Editor saves markdown',
    });
    const ok = await req('POST', `/api/v1/work/issues/${issue.id}/approve`, {
      requestId: randomUUID(),
      expectedScopeVersion: issue.scopeVersion,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.kind).toBe('implement');
    expect(ok.body.snapshot.objective).toBe('Add markdown editor');
    expect(ok.body.snapshot.description).toBe('Need a real editor.');
    expect(ok.body.snapshot.allowedRepositoryIds).toEqual([repo.id]);
    expect(ok.body.snapshot.requiredArtifactRoles).toEqual([
      { role: 'pr', kind: 'pr', repositoryId: repo.id },
    ]);
    expect(ok.body.snapshot.criteria).toEqual([{ id: 'c1', text: 'Editor saves markdown' }]);
    expect(ok.body.snapshot.requiresIndependentReview).toBe(false);
    expect(ok.body.snapshot.modelPolicy).toBeUndefined();
  });

  it('copies the factory independent-review flag when approval omits the snapshot', async () => {
    const project = await seedProject('managed', 'review');
    const repo = await seedRepo();
    await testDb.insert(projectRepositories).values({
      projectId: project.id,
      repositoryId: repo.id,
    });
    await createFactoryProfilesService(testDb).upsert(project.id, {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      requiresIndependentReview: true,
    });
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Factory omitted snapshot',
    });
    const ok = await req('POST', `/api/v1/work/issues/${issue.id}/approve`, {
      requestId: randomUUID(),
      expectedScopeVersion: issue.scopeVersion,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.snapshot.requiresIndependentReview).toBe(true);
  });

  it('keeps an omitted previous independent-review flag off when revising', async () => {
    const project = await seedProject('managed', 'review');
    const repo = await seedRepo();
    await testDb.insert(projectRepositories).values({
      projectId: project.id,
      repositoryId: repo.id,
    });
    await createFactoryProfilesService(testDb).upsert(project.id, {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      requiresIndependentReview: true,
    });
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Legacy omitted review flag',
    });
    const user = await seedUser();
    const snapshot = implementSnapshot(repo.id);
    expect(snapshot.requiresIndependentReview).toBeUndefined();
    const order = await createWorkOrdersService(testDb).approve(
      issue.id,
      issue.scopeVersion,
      snapshot,
      `user:${user.id}`,
      randomUUID(),
    );
    expect(order.snapshot.requiresIndependentReview).toBeUndefined();

    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'revise-token', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Agent',
      kind: 'interactive',
      capacity: 1,
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: [],
    });
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: issue.id,
        agentId: agent.id,
        ownerTokenId: token!.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Agent',
        expiresAt: new Date(Date.now() + 60 * 60_000),
      })
      .returning();
    await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
    await testDb
      .update(issuesTable)
      .set({ status: 'in_progress' })
      .where(eq(issuesTable.id, issue.id));
    const submitted = await createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: run!.id, requestId: randomUUID() },
      {
        summary: 'Shipped',
        checks: [{ criterionId: 'c1', result: 'fail', evidence: 'needs revision' }],
        artifacts: [
          {
            role: 'patch',
            kind: 'pr',
            value: 'https://github.com/owner/repo-a/pull/7',
            repositoryId: repo.id,
            headSha: HEAD_A,
          },
        ],
      },
    );
    const issueNow = await issueRow(issue.id);
    const revised = await req('POST', `/api/v1/work/orders/${order.id}/revise`, {
      requestId: randomUUID(),
      expectedScopeVersion: issueNow.scopeVersion,
      expectedDeliveryId: submitted.deliveryId,
      feedbackMd: 'Rebuild from the current issue text.',
    });
    expect(revised.status).toBe(201);
    expect(revised.body.snapshot.requiresIndependentReview).toBe(false);
  });

  it('agent registration pairs an existing token, conflicts on duplicates, and refuses revoked tokens', async () => {
    const created = await req('POST', '/api/v1/settings/api-tokens', { name: 'runner-machine' });
    expect(created.status).toBe(201);
    const tokenId = created.body.id as number;

    const registered = await req('POST', '/api/v1/work/agents', {
      tokenId,
      displayName: 'Laptop runner',
      kind: 'runner',
      capacity: 2,
      allowedProjectIds: [],
      allowedRepositoryIds: [],
      capabilityLabels: ['git'],
    });
    expect(registered.status).toBe(201);
    expect(registered.body.tokenId).toBe(tokenId);
    expect(registered.body.capacity).toBe(2);

    const duplicate = await req('POST', '/api/v1/work/agents', {
      tokenId,
      displayName: 'Again',
      kind: 'runner',
    });
    expect(duplicate.status).toBe(409);

    const second = await req('POST', '/api/v1/settings/api-tokens', { name: 'revoked-machine' });
    await req('DELETE', `/api/v1/settings/api-tokens/${second.body.id}`);
    const revoked = await req('POST', '/api/v1/work/agents', {
      tokenId: second.body.id,
      displayName: 'Revoked',
      kind: 'runner',
    });
    expect(revoked.status).toBe(403);

    const list = await req('GET', '/api/v1/work/agents');
    expect(list.status).toBe(200);
    const mine = (list.body as any[]).find((a) => a.id === registered.body.id);
    expect(mine.tokenName).toBe('runner-machine');
    expect(mine.tokenRevoked).toBe(false);
  });

  it('manual accept is blocked by missing required-PR evidence and succeeds once verified', async () => {
    const s = await seedSubmitted({ requiresHumanReview: true });
    const requestId = randomUUID();
    const blocked = await req('POST', `/api/v1/work/orders/${s.order.id}/accept`, {
      requestId,
      expectedDeliveryId: s.deliveryId,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/required_pr_unverified/);
    expect((await orderRow(s.order.id)).state).toBe('submitted');
    expect((await issueRow(s.issue.id)).status).toBe('review');

    await mergeRepoA(s.repo, s.issue.key);

    const wrongDelivery = await req('POST', `/api/v1/work/orders/${s.order.id}/accept`, {
      requestId: randomUUID(),
      expectedDeliveryId: s.deliveryId + 999,
    });
    expect(wrongDelivery.status).toBe(409);

    const accepted = await req('POST', `/api/v1/work/orders/${s.order.id}/accept`, {
      requestId,
      expectedDeliveryId: s.deliveryId,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.orderState).toBe('accepted');
    expect((await orderRow(s.order.id)).state).toBe('accepted');
    expect((await issueRow(s.issue.id)).status).toBe('done');
    const acceptedAt = (await orderRow(s.order.id)).acceptedAt;

    // Replay: same request returns the recorded result, no second transition.
    const replay = await req('POST', `/api/v1/work/orders/${s.order.id}/accept`, {
      requestId,
      expectedDeliveryId: s.deliveryId,
    });
    expect(replay.status).toBe(200);
    expect((await orderRow(s.order.id)).acceptedAt).toEqual(acceptedAt);
    const doneMoves = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, s.issue.id));
    expect(
      doneMoves.filter(
        (a) => a.kind === 'status_changed' && (a.payload as any).to === 'done',
      ),
    ).toHaveLength(1);
  });

  it('manual accept refuses failing checks even when the PR is verified', async () => {
    const s = await seedSubmitted({ checkResult: 'fail', requiresHumanReview: true });
    await mergeRepoA(s.repo, s.issue.key);
    const refused = await req('POST', `/api/v1/work/orders/${s.order.id}/accept`, {
      requestId: randomUUID(),
      expectedDeliveryId: s.deliveryId,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/checks_not_passing/);
    expect((await issueRow(s.issue.id)).status).toBe('review');
  });

  it('manual accept completes a non-PR research delivery without GitHub', async () => {
    const project = await seedProject('managed', 'none');
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Research',
    });
    const user = await seedUser();
    const order = await createWorkOrdersService(testDb).approve(
      issue.id,
      issue.scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
      'research',
    );
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'researcher', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Researcher',
      kind: 'interactive',
      allowedProjectIds: [project.id],
    });
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: issue.id,
        agentId: agent.id,
        ownerTokenId: token!.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Researcher',
        expiresAt: new Date(Date.now() + 60 * 60_000),
      })
      .returning();
    await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
    await testDb.update(issuesTable).set({ status: 'in_progress' }).where(eq(issuesTable.id, issue.id));
    const submitted = await createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: run!.id, requestId: randomUUID() },
      {
        summary: 'Findings',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'report attached' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'Full report text' }],
      },
    );
    const accepted = await req('POST', `/api/v1/work/orders/${order.id}/accept`, {
      requestId: randomUUID(),
      expectedDeliveryId: submitted.deliveryId,
    });
    expect(accepted.status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe('done');
  });

  it('revise supersedes the submitted order, records feedback, and approves the replacement in one call', async () => {
    const s = await seedSubmitted({ checkResult: 'fail' });
    const issueNow = await issueRow(s.issue.id);
    const noFeedback = await req('POST', `/api/v1/work/orders/${s.order.id}/revise`, {
      requestId: randomUUID(),
      expectedScopeVersion: issueNow.scopeVersion,
      expectedDeliveryId: s.deliveryId,
      feedbackMd: '',
      kind: 'implement',
      snapshot: implementSnapshot(s.repo.id),
    });
    expect(noFeedback.status).toBe(400);

    const revised = await req('POST', `/api/v1/work/orders/${s.order.id}/revise`, {
      requestId: randomUUID(),
      expectedScopeVersion: issueNow.scopeVersion,
      expectedDeliveryId: s.deliveryId,
      feedbackMd: 'Check c1 failed: rerun the failing test and resubmit.',
      kind: 'implement',
      snapshot: implementSnapshot(s.repo.id, { objective: 'Ship the thing, fixed' }),
    });
    expect(revised.status).toBe(201);
    expect(revised.body.id).not.toBe(s.order.id);
    expect(revised.body.state).toBe('queued');
    expect((await orderRow(s.order.id)).state).toBe('superseded');
    expect((await issueRow(s.issue.id)).status).toBe('todo');
    const feedback = await testDb.select().from(comments).where(eq(comments.issueId, s.issue.id));
    expect(feedback.some((c) => c.bodyMd.includes('rerun the failing test'))).toBe(true);
  });

  it('revises from the current issue when snapshot is omitted', async () => {
    const s = await seedSubmitted({ checkResult: 'fail' });
    await testDb.insert(projectRepositories).values({
      projectId: s.issue.projectId,
      repositoryId: s.repo.id,
    });
    const issueNow = await issueRow(s.issue.id);
    const revised = await req('POST', `/api/v1/work/orders/${s.order.id}/revise`, {
      requestId: randomUUID(),
      expectedScopeVersion: issueNow.scopeVersion,
      expectedDeliveryId: s.deliveryId,
      feedbackMd: 'Please rebuild from the current issue text.',
    });
    expect(revised.status).toBe(201);
    expect(revised.body.kind).toBe('implement');
    expect(revised.body.snapshot.objective).toBe(s.issue.title);
    expect(revised.body.snapshot.allowedRepositoryIds).toEqual([s.repo.id]);
  });

  it('stop, retry, supersede and cancel act through the REST order endpoints', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Lifecycle',
    });
    const user = await seedUser();
    const svc = createWorkOrdersService(testDb);
    const order = await svc.approve(
      issue.id,
      issue.scopeVersion,
      implementSnapshot(repo.id),
      `user:${user.id}`,
      randomUUID(),
      'implement',
    );

    const stopped = await req('POST', `/api/v1/work/orders/${order.id}/stop`, {
      requestId: randomUUID(),
    });
    expect(stopped.status).toBe(200);
    expect((await orderRow(order.id)).state).toBe('held');
    expect((await issueRow(issue.id)).status).toBe('blocked');

    const retried = await req('POST', `/api/v1/work/orders/${order.id}/retry`, {
      requestId: randomUUID(),
    });
    expect(retried.status).toBe(200);
    expect((await orderRow(order.id)).state).toBe('queued');
    expect((await issueRow(issue.id)).status).toBe('todo');

    const order2 = await svc.approve(
      issue.id,
      (await issueRow(issue.id)).scopeVersion,
      implementSnapshot(repo.id),
      `user:${user.id}`,
      randomUUID(),
      'implement',
    ).catch((e) => e);
    // The retried order is still current, so a second approval conflicts;
    // supersede it through REST instead.
    expect((order2 as ApiError).status).toBe(409);

    const superseded = await req('POST', `/api/v1/work/orders/${order.id}/supersede`, {
      requestId: randomUUID(),
    });
    expect(superseded.status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe('backlog');

    const order3 = await svc.approve(
      issue.id,
      (await issueRow(issue.id)).scopeVersion,
      implementSnapshot(repo.id),
      `user:${user.id}`,
      randomUUID(),
      'implement',
    );
    const cancelled = await req('POST', `/api/v1/work/orders/${order3.id}/cancel`, {
      requestId: randomUUID(),
    });
    expect(cancelled.status).toBe(200);
    expect((await orderRow(order3.id)).state).toBe('cancelled');
    expect((await issueRow(issue.id)).status).toBe('cancelled');
  });

  it('acknowledge-children completes a managed parent only with exact terminal children and explicit cancelled IDs', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb);
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent' });
    const done = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Done child',
      parentId: parent.id,
    });
    const cancelled = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Cancelled child',
      parentId: parent.id,
    });
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, done.id));
    await testDb
      .update(issuesTable)
      .set({ status: 'cancelled' })
      .where(eq(issuesTable.id, cancelled.id));

    // Ordinary status patches cannot bypass the acknowledgment.
    const bypass = await req('PATCH', `/api/v1/issues/${parent.id}`, { status: 'done' });
    expect(bypass.status).toBe(409);

    const wrongIds = await req('POST', `/api/v1/work/issues/${parent.id}/acknowledge-children`, {
      requestId: randomUUID(),
      childIds: [done.id],
      cancelledChildIds: [cancelled.id],
    });
    expect(wrongIds.status).toBe(409);

    const missingCancelled = await req(
      'POST',
      `/api/v1/work/issues/${parent.id}/acknowledge-children`,
      {
        requestId: randomUUID(),
        childIds: [done.id, cancelled.id],
        cancelledChildIds: [],
      },
    );
    expect(missingCancelled.status).toBe(409);

    const ack = await req('POST', `/api/v1/work/issues/${parent.id}/acknowledge-children`, {
      requestId: randomUUID(),
      childIds: [done.id, cancelled.id],
      cancelledChildIds: [cancelled.id],
    });
    expect(ack.status).toBe(200);
    expect(ack.body.issueStatus).toBe('done');
    expect(ack.body.done).toBe(1);
    expect(ack.body.cancelled).toBe(1);
    expect((await issueRow(parent.id)).status).toBe('done');
  });

  it('acknowledge-children with all children cancelled cancels the parent instead of accepting it', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb);
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent' });
    const child = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Only child',
      parentId: parent.id,
    });
    await testDb.update(issuesTable).set({ status: 'cancelled' }).where(eq(issuesTable.id, child.id));
    const ack = await req('POST', `/api/v1/work/issues/${parent.id}/acknowledge-children`, {
      requestId: randomUUID(),
      childIds: [child.id],
      cancelledChildIds: [child.id],
    });
    expect(ack.status).toBe(200);
    expect(ack.body.issueStatus).toBe('cancelled');
    expect((await issueRow(parent.id)).status).toBe('cancelled');
  });

  it('project reconcile expires due runs without launching work', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Expiring',
    });
    const user = await seedUser();
    const order = await createWorkOrdersService(testDb).approve(
      issue.id,
      issue.scopeVersion,
      implementSnapshot(repo.id),
      `user:${user.id}`,
      randomUUID(),
      'implement',
    );
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'exp-token', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Exp',
      kind: 'interactive',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
    });
    await testDb.insert(agentRuns).values({
      orderId: order.id,
      issueId: issue.id,
      agentId: agent.id,
      ownerTokenId: token!.id,
      attempt: 1,
      state: 'running',
      agentDisplayName: 'Exp',
      expiresAt: new Date(Date.now() - 60_000),
    });
    await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
    await testDb.update(issuesTable).set({ status: 'in_progress' }).where(eq(issuesTable.id, issue.id));

    const reconciled = await req('POST', `/api/v1/work/projects/${project.id}/reconcile`, {
      limit: 5,
    });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.expiredRuns).toBeGreaterThanOrEqual(1);
    expect((await orderRow(order.id)).state).toBe('retry_wait');
    expect((await issueRow(issue.id)).status).toBe('todo');
  });

  it('Fix C (I7): project reconcile forwards afterOrderId and returns nextCursor', async () => {
    const s = await seedSubmitted({ requiresHumanReview: true });
    const page = await req('POST', `/api/v1/work/projects/${s.project.id}/reconcile`, {});
    expect(page.status).toBe(200);
    expect(page.body.scanned).toBe(1);
    expect(page.body.nextCursor).toBeNull();

    // Resuming after the only submitted order scans nothing.
    const after = await req('POST', `/api/v1/work/projects/${s.project.id}/reconcile`, {
      afterOrderId: s.order.id,
    });
    expect(after.status).toBe(200);
    expect(after.body.scanned).toBe(0);
    expect(after.body.nextCursor).toBeNull();

    const bad = await req('POST', `/api/v1/work/projects/${s.project.id}/reconcile`, {
      afterOrderId: 0,
    });
    expect(bad.status).toBe(400);
  });

  it('list responses carry explicit executionMode and defaults stay managed', async () => {
    const created = await req('POST', '/api/v1/projects', {
      name: 'Fresh',
      slug: 'fresh',
      keyPrefix: 'FR',
    });
    expect(created.status).toBe(201);
    expect(created.body.executionMode).toBe('managed');
    const issue = await createIssuesService(testDb).createIssue({
      projectId: created.body.id,
      title: 'Listed',
    });
    const list = await req('GET', `/api/v1/issues?projectId=${created.body.id}`);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].id).toBe(issue.id);
    expect(list.body[0].executionMode).toBe('managed');
  });

  it('refuses a switch back to legacy', async () => {
    const project = await seedProject('managed');
    const res = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
      mode: 'legacy',
      confirm: true,
      requestId: randomUUID(),
    });
    expect(res.status).toBe(409);
  });

  it('legacy claim, heartbeat, and complete refuse every project', async () => {
    const created = await req('POST', '/api/v1/projects', {
      name: 'Managed default',
      slug: 'managed-default',
      keyPrefix: 'MD',
    });
    expect(created.status).toBe(201);
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({
      projectId: created.body.id,
      title: 'No legacy claim',
    });
    const claimErr = await issuesSvc.claimIssue(issue.key).catch((e) => e);
    expect(claimErr).toBeInstanceOf(ApiError);
    expect((claimErr as ApiError).status).toBe(409);
    const beatErr = await issuesSvc.heartbeatIssue(issue.key).catch((e) => e);
    expect(beatErr).toBeInstanceOf(ApiError);
    expect((beatErr as ApiError).status).toBe(409);
  });

  it('registerAgent refuses a revoked token and acquisition rechecks revocation', async () => {
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'revoked-token', tokenHash: hashToken(`tb_${randomUUID()}`), revokedAt: new Date() })
      .returning();
    const err = await createAgentsService(testDb)
      .registerAgent({ tokenId: token!.id, displayName: 'Nope', kind: 'runner' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);

    const project = await seedProject('managed');
    const [live] = await testDb
      .insert(apiTokens)
      .values({ name: 'live-token', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: live!.id,
      displayName: 'Live',
      kind: 'interactive',
      allowedProjectIds: [project.id],
    });
    await testDb.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, live!.id));
    const acquireErr = await createWorkQueueService(testDb)
      .acquire({ tokenId: live!.id, tokenName: live!.name }, { agentId: agent.id, requestId: randomUUID() })
      .catch((e) => e);
    expect(acquireErr).toBeInstanceOf(ApiError);
    expect((acquireErr as ApiError).status).toBe(403);
  });

  it('withReceipt distinguishes execute-side unique violations from reservation races', async () => {
    const user = await seedUser();
    let calls = 0;
    const failure = Object.assign(new Error('duplicate key from execute'), { code: '23505' });
    const err = await withReceipt(
      testDb,
      {
        ownerKey: `user:${user.id}`,
        operation: 'execute_unique_probe',
        requestId: randomUUID(),
        input: { probe: true },
      },
      async () => {
        calls += 1;
        throw failure;
      },
    ).catch((e) => e);
    expect(err).toBe(failure);
    expect(calls).toBe(1);
  });
});
