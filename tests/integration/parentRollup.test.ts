import { createHmac, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  agentRuns,
  apiTokens,
  issues,
  projects,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { runLegacyBackfill } from '../../src/server/services/legacyBackfill.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';
const HEAD = 'a'.repeat(40);
const MERGE_COMMIT = 'e'.repeat(40);
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };
let ownerKey: string;
let nextPr = 1;

function sign(raw: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

async function setupSession(): Promise<void> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const value = (name: string) => new RegExp(`${name}=([^;]+)`).exec(setCookie)![1]!;
  session = {
    cookie: `tb_session=${value('tb_session')}; tb_csrf=${value('tb_csrf')}`,
    csrf: value('tb_csrf'),
  };
  const [user] = await testDb.select().from(users);
  ownerKey = `user:${String(user!.id)}`;
}

async function req(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie: session.cookie,
      'x-csrf-token': session.csrf,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function seedWorld() {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: 'Managed',
      slug: 'managed',
      keyPrefix: 'IS',
      executionMode: 'managed',
      onPrMerged: 'done',
    })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({
      name: 'Repo',
      slug: 'repo',
      githubFullName: 'owner/repo',
      githubRepoId: 111_001,
      defaultBranch: 'main',
    })
    .returning();
  return { project: project!, repo: repo! };
}

type World = Awaited<ReturnType<typeof seedWorld>>;

function snapshot(repoId: number, requiresHumanReview: boolean): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: '',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'pr', kind: 'pr', repositoryId: repoId }],
    requiresHumanReview,
    maxAttempts: 3,
    initialBaseCommits: [],
    modelPolicy: {
      mode: 'exact',
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
      reasoningEffort: 'high',
    },
  };
}

async function seedFamily(world: World) {
  const parent = await insertUnqueuedIssue(testDb, {
    projectId: world.project.id,
    title: 'Parent',
    repositoryIds: [world.repo.id],
  });
  const childA = await insertUnqueuedIssue(testDb, {
    projectId: world.project.id,
    title: 'A',
    parentId: parent.id,
    repositoryIds: [world.repo.id],
  });
  const childB = await insertUnqueuedIssue(testDb, {
    projectId: world.project.id,
    title: 'B',
    parentId: parent.id,
    repositoryIds: [world.repo.id],
  });
  return { parent, childA, childB };
}

async function seedAgent(world: World) {
  const rawToken = `tb_rollup-${randomUUID()}`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: 'agent', tokenHash: hashToken(rawToken) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Agent',
    kind: 'interactive',
    capacity: 4,
    allowedProjectIds: [world.project.id],
    allowedRepositoryIds: [world.repo.id],
    capabilityLabels: [],
  });
  return { token: token!, agent };
}

async function deliverMerge(repo: World['repo'], issueKey: string, number: number) {
  const payload = {
    action: 'closed',
    repository: { id: repo.githubRepoId, full_name: repo.githubFullName },
    pull_request: {
      number,
      title: `Fixes ${issueKey}`,
      body: `Fixes ${issueKey}`,
      html_url: `https://github.com/${repo.githubFullName}/pull/${String(number)}`,
      state: 'closed',
      merged: true,
      merge_commit_sha: MERGE_COMMIT,
      head: { ref: `${issueKey}-work`, sha: HEAD },
      user: { login: 'dev' },
    },
  };
  const raw = JSON.stringify(payload);
  const res = await app.request('/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-hub-signature-256': sign(raw),
    },
    body: raw,
  });
  expect(res.status).toBe(200);
}

async function submitVerified(
  world: World,
  issue: { id: number; key: string; scopeVersion: number },
  requiresHumanReview: boolean,
) {
  const number = nextPr++;
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot(world.repo.id, requiresHumanReview),
    ownerKey,
    randomUUID(),
  );
  const { token, agent } = await seedAgent(world);
  const [run] = await testDb
    .insert(agentRuns)
    .values({
      orderId: order.id,
      issueId: issue.id,
      agentId: agent.id,
      ownerTokenId: token.id,
      attempt: 1,
      state: 'running',
      agentDisplayName: 'Agent',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
  await testDb.update(issues).set({ status: 'in_progress' }).where(eq(issues.id, issue.id));
  await deliverMerge(world.repo, issue.key, number);
  const submitted = await createDeliveriesService(testDb).submit(
    { tokenId: token.id, tokenName: token.name },
    { runId: run!.id, requestId: randomUUID() },
    {
      summary: 'Shipped',
      checks: [{ criterionId: 'c1', result: 'pass', evidence: 'ok' }],
      artifacts: [
        {
          role: 'pr',
          kind: 'pr',
          value: `https://github.com/owner/repo/pull/${String(number)}`,
          repositoryId: world.repo.id,
          headSha: HEAD,
        },
      ],
    },
  );
  return { order, deliveryId: submitted.deliveryId, number };
}

async function markChildShipped(world: World, issue: { id: number; scopeVersion: number }) {
  await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot(world.repo.id, true),
    ownerKey,
    randomUUID(),
  );
  const number = nextPr++;
  await deliverMerge(world.repo, (await issueRow(issue.id)).key, number);
  const shipped = await req('POST', `/api/v1/work/issues/${String(issue.id)}/mark-shipped`, {
    requestId: randomUUID(),
  });
  expect(shipped.status).toBe(200);
}

async function issueRow(id: number) {
  const [row] = await testDb.select().from(issues).where(eq(issues.id, id));
  return row!;
}

async function rollupActivities(issueId: number) {
  const rows = await testDb
    .select()
    .from(activities)
    .where(eq(activities.issueId, issueId))
    .orderBy(asc(activities.id));
  return rows.filter(
    (a) => a.kind === 'status_changed' && (a.payload as { reason?: string }).reason === 'sub_issues_completed',
  );
}

describe.skipIf(!url)('managed parent rollup (TB-89)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
    await setupSession();
    nextPr = 1;
  });

  it('auto-accept of the last sub-issue moves the parent to done with one system activity', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);

    await submitVerified(world, childA, false);
    expect((await issueRow(childA.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);

    await submitVerified(world, childB, false);
    expect((await issueRow(childB.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('done');
    const acts = await rollupActivities(parent.id);
    expect(acts).toHaveLength(1);
    expect(acts[0]!.payload).toMatchObject({ reason: 'sub_issues_completed', system: true });
  });

  it('manual accept of the last sub-issue moves the parent to done', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    const first = await submitVerified(world, childA, true);
    expect((await issueRow(childA.id)).status).toBe('review');
    const acceptedA = await createReconcileDeliveryService(testDb).acceptDelivery({
      orderId: first.order.id,
      ownerKey,
      requestId: randomUUID(),
      expectedDeliveryId: first.deliveryId,
    });
    expect(acceptedA.issueStatus).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('backlog');

    const second = await submitVerified(world, childB, true);
    const acceptedB = await req('POST', `/api/v1/work/orders/${String(second.order.id)}/accept`, {
      requestId: randomUUID(),
      expectedDeliveryId: second.deliveryId,
    });
    expect(acceptedB.status).toBe(200);
    expect((await issueRow(childB.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('done');
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });

  it('Mark as shipped of the last sub-issue moves the parent to done', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    await markChildShipped(world, childA);
    expect((await issueRow(childA.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('backlog');

    await markChildShipped(world, childB);
    expect((await issueRow(childB.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('done');
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });

  it('leaves the parent open while one sub-issue is still open', async () => {
    const world = await seedWorld();
    const { parent, childA } = await seedFamily(world);
    await submitVerified(world, childA, false);
    expect((await issueRow(childA.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);
  });

  it('leaves the parent open when a sub-issue is cancelled', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    const cancelled = await req('PATCH', `/api/v1/issues/${String(childB.id)}`, { status: 'cancelled' });
    expect(cancelled.status).toBe(200);
    await submitVerified(world, childA, false);
    expect((await issueRow(childA.id)).status).toBe('done');
    expect((await issueRow(childB.id)).status).toBe('cancelled');
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);
  });

  it('concurrent last acceptances complete the parent once', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    const first = await submitVerified(world, childA, true);
    const second = await submitVerified(world, childB, true);
    expect((await issueRow(parent.id)).status).toBe('backlog');

    const settled = await Promise.all([
      createReconcileDeliveryService(testDb).acceptDelivery({
        orderId: first.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: first.deliveryId,
      }),
      createReconcileDeliveryService(testDb).acceptDelivery({
        orderId: second.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: second.deliveryId,
      }),
    ]);
    expect(settled.map((r) => r.issueStatus)).toEqual(['done', 'done']);
    expect((await issueRow(parent.id)).status).toBe('done');
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });

  it('does not close a reopened parent by editing a sub-issue or restarting the server', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    await submitVerified(world, childA, false);
    await submitVerified(world, childB, false);
    expect((await issueRow(parent.id)).status).toBe('done');

    const reopened = await req('PATCH', `/api/v1/issues/${String(parent.id)}`, { status: 'backlog' });
    expect(reopened.status).toBe(200);
    expect((await issueRow(parent.id)).status).toBe('backlog');

    const edited = await req('PATCH', `/api/v1/issues/${String(childA.id)}`, { priority: 'high' });
    expect(edited.status).toBe(200);
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(1);

    await runLegacyBackfill(testDb);
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });

  it('leaves the parent open while the parent itself has a live work order', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    await testDb.insert(workOrders).values({
      issueId: parent.id,
      state: 'queued',
      kind: 'implement',
      scopeVersion: parent.scopeVersion,
      snapshot: snapshot(world.repo.id, false),
    });
    await submitVerified(world, childA, false);
    await submitVerified(world, childB, false);
    expect((await issueRow(childA.id)).status).toBe('done');
    expect((await issueRow(childB.id)).status).toBe('done');
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);
  });

  it('a pull request merge does not complete a managed sub-issue or its parent', async () => {
    const world = await seedWorld();
    const { parent, childA, childB } = await seedFamily(world);
    await submitVerified(world, childA, false);
    await createWorkOrdersService(testDb).approve(
      childB.id,
      childB.scopeVersion,
      snapshot(world.repo.id, false),
      ownerKey,
      randomUUID(),
    );
    await deliverMerge(world.repo, childB.key, nextPr++);
    expect((await issueRow(childB.id)).status).not.toBe('done');
    expect((await issueRow(parent.id)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);
  });
});
