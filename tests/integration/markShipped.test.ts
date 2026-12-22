import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  agentRuns,
  apiTokens,
  issueQuestions,
  issues,
  projects,
  pullRequestMergeObservations,
  qaRequests,
  repositories,
  reviewRequests,
  users,
  workEvents,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createInsightsService } from '../../src/server/services/insights.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createReviewsService } from '../../src/server/services/reviews.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import type { PrState, WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const HEAD = 'a'.repeat(40);

let app: ReturnType<typeof createApp>;
let session: { cookie: string; csrf: string };
let ownerKey: string;

async function req(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const res = await app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(headers ?? { cookie: session.cookie, 'x-csrf-token': session.csrf }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function setupSession(): Promise<void> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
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

async function seedWorld() {
  const [project] = await testDb
    .insert(projects)
    .values({ name: 'P', slug: 'is', keyPrefix: 'IS', executionMode: 'managed', onPrMerged: 'done' })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'Repo A', slug: 'repo-a', githubFullName: 'owner/repo-a', defaultBranch: 'main' })
    .returning();
  return { project: project!, repo: repo! };
}

type World = Awaited<ReturnType<typeof seedWorld>>;

function snapshot(repoId: number): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: '',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: repoId }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
}

const newIssue = (world: World, title = 'Task', parentId?: number) =>
  insertUnqueuedIssue(testDb, { projectId: world.project.id, title, parentId });

let prNumber = 0;
async function linkPr(world: World, issueKey: string, state: PrState = 'merged'): Promise<void> {
  const number = ++prNumber;
  await createPullRequestsService(testDb).linkPullRequest(issueKey, {
    repositoryId: world.repo.id,
    number,
    url: `https://github.com/owner/repo-a/pull/${String(number)}`,
    state,
  });
}

/** An issue with a queued order and a merged PR, in the given order state. */
async function seedOrder(
  world: World,
  state: (typeof workOrders.$inferSelect)['state'] = 'queued',
  pr: PrState | null = 'merged',
) {
  const issue = await newIssue(world);
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot(world.repo.id),
    ownerKey,
    randomUUID(),
  );
  await testDb.update(workOrders).set({ state }).where(eq(workOrders.id, order.id));
  if (pr !== null) await linkPr(world, issue.key, pr);
  return { issue, order };
}

async function seedAgent(world: World) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: 'agent-token', tokenHash: hashToken(`tb_${randomUUID()}`) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Agent',
    kind: 'interactive',
    capacity: 1,
    allowedProjectIds: [world.project.id],
    allowedRepositoryIds: [world.repo.id],
    capabilityLabels: [],
  });
  return { token: token!, agent };
}

async function seedRun(
  world: World,
  seeded: Awaited<ReturnType<typeof seedOrder>>,
  state: 'running' | 'waiting_answer',
) {
  const { token, agent } = await seedAgent(world);
  const [run] = await testDb
    .insert(agentRuns)
    .values({
      orderId: seeded.order.id,
      issueId: seeded.issue.id,
      agentId: agent.id,
      ownerTokenId: token.id,
      attempt: 1,
      state,
      agentDisplayName: 'Agent',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  return { token, run: run! };
}

/** A real submitted delivery whose required check failed: acceptance stays blocked. */
async function seedSubmitted(world: World) {
  const seeded = await seedOrder(world, 'queued', null);
  const { token, run } = await seedRun(world, seeded, 'running');
  await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, seeded.order.id));
  await testDb.update(issues).set({ status: 'in_progress' }).where(eq(issues.id, seeded.issue.id));
  const submitted = await createDeliveriesService(testDb).submit(
    { tokenId: token.id, tokenName: token.name },
    { runId: run.id, requestId: randomUUID() },
    {
      summary: 'Shipped',
      checks: [{ criterionId: 'c1', result: 'fail', evidence: 'e1' }],
      artifacts: [
        {
          role: 'patch',
          kind: 'pr',
          value: 'https://github.com/owner/repo-a/pull/900',
          repositoryId: world.repo.id,
          headSha: HEAD,
        },
      ],
    },
  );
  await linkPr(world, seeded.issue.key);
  return { ...seeded, deliveryId: submitted.deliveryId };
}

async function requestReview(deliveryId: number) {
  return createReviewsService(testDb).requestReview(deliveryId, ownerKey, randomUUID(), {
    modelPolicy: {
      mode: 'exact',
      profileId: 'profile-claude',
      provider: 'anthropic',
      model: 'claude-opus-5',
    },
  });
}

const ship = (issueId: number, requestId = randomUUID()) =>
  req('POST', `/api/v1/work/issues/${String(issueId)}/mark-shipped`, { requestId });

const view = async (issueId: number) => (await req('GET', `/api/v1/work/issues/${String(issueId)}`)).body;

const issueRow = async (id: number) =>
  (await testDb.select().from(issues).where(eq(issues.id, id)))[0]!;

const ordersOf = (issueId: number) =>
  testDb.select().from(workOrders).where(eq(workOrders.issueId, issueId)).orderBy(asc(workOrders.id));

async function shippedFacts(issueId: number) {
  const rows = await testDb.select().from(activities).where(eq(activities.issueId, issueId));
  return rows.filter((row) => (row.payload as { markedShipped?: boolean }).markedShipped === true);
}

/** Nothing about a mark-as-shipped may read as verified evidence. */
async function expectNoEvidenceWritten(observationsBefore: number) {
  expect(await testDb.select().from(pullRequestMergeObservations)).toHaveLength(observationsBefore);
  expect((await testDb.select().from(workOrders)).filter((o) => o.acceptedAt !== null)).toEqual([]);
  expect((await testDb.select().from(workOrders)).filter((o) => o.state === 'accepted')).toEqual([]);
  expect((await testDb.select().from(workEvents)).filter((e) => e.kind === 'order_accepted')).toEqual([]);
  expect((await testDb.select().from(reviewRequests)).filter((r) => r.verdict !== null)).toEqual([]);
  expect(await testDb.select().from(qaRequests)).toEqual([]);
  expect((await testDb.select().from(workOrders)).filter((o) => o.kind === 'qa')).toEqual([]);
}

async function expectRefused(issueId: number, message: RegExp) {
  const before = await issueRow(issueId);
  const res = await ship(issueId);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(message);
  expect((await issueRow(issueId)).status).toBe(before.status);
  expect(await shippedFacts(issueId)).toEqual([]);
  expect((await view(issueId)).availableActions).not.toContain('mark_shipped');
}

describe.skipIf(!url)('mark as shipped', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await setupSession();
  });

  it.each(['queued', 'retry_wait', 'held'] as const)('completes an issue from a %s order', async (state) => {
    const world = await seedWorld();
    const { issue, order } = await seedOrder(world, state);
    const offered = await view(issue.id);
    expect(offered.availableActions).toContain('mark_shipped');
    expect(offered.mergedPullRequests).toEqual([`repo-a#${String(prNumber)}`]);
    expect(offered.markedShipped).toBe(false);

    const res = await ship(issue.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ issueId: issue.id, issueStatus: 'done' });
    expect((await issueRow(issue.id)).status).toBe('done');
    const orders = await ordersOf(issue.id);
    expect(orders.map((o) => [o.id, o.state])).toEqual([[order.id, 'superseded']]);
    expect(orders[0]!.endedAt).not.toBeNull();

    const [fact, ...rest] = await shippedFacts(issue.id);
    expect(rest).toEqual([]);
    expect(fact).toMatchObject({
      kind: 'status_changed',
      actorKind: 'user',
      payload: { to: 'done', workOrderId: order.id, pullRequests: offered.mergedPullRequests },
    });
    const events = await testDb.select().from(workEvents).where(eq(workEvents.orderId, order.id));
    expect(events.at(-1)).toMatchObject({
      kind: 'order_superseded',
      actorKind: 'user',
      reason: 'marked_shipped',
    });
    await expectNoEvidenceWritten(0);

    const after = await view(issue.id);
    expect(after.markedShipped).toBe(true);
    expect(after.availableActions).toEqual([]);
    expect(after.blockedReasons).toEqual([]);

    const overview = await req('GET', '/api/v1/work/overview');
    expect(
      Object.values(overview.body.sections as Record<string, { items: { issueId: number }[] }>)
        .flatMap((section) => section.items)
        .filter((item) => item.issueId === issue.id),
    ).toEqual([]);
    const { managed } = await createInsightsService(testDb).getInsights('all');
    expect(managed.acceptedCycles).toBe(0);
    expect(managed.cancelledCycles).toBe(0);
  });

  it('ends a waiting run and withdraws its open question', async () => {
    const world = await seedWorld();
    const seeded = await seedOrder(world, 'waiting_answer');
    const { run } = await seedRun(world, seeded, 'waiting_answer');
    await testDb
      .insert(issueQuestions)
      .values({ issueId: seeded.issue.id, runId: run.id, authorKind: 'agent', questionMd: 'Which?' });

    expect((await ship(seeded.issue.id)).status).toBe(200);
    expect((await testDb.select().from(agentRuns))[0]!.state).toBe('cancelled');
    expect((await testDb.select().from(issueQuestions))[0]!.status).toBe('withdrawn');
    await expectNoEvidenceWritten(0);
  });

  it('completes a submitted delivery without accepting it and ends its pending review', async () => {
    const world = await seedWorld();
    const { issue, order, deliveryId } = await seedSubmitted(world);
    const review = await requestReview(deliveryId);
    await expectRefused(review.reviewIssueId, /review and QA issues/);
    const observations = (await testDb.select().from(pullRequestMergeObservations)).length;

    expect((await ship(issue.id)).status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe('done');
    expect((await ordersOf(issue.id))[0]!.id).toBe(order.id);
    expect((await ordersOf(issue.id))[0]!.state).toBe('superseded');
    expect((await testDb.select().from(reviewRequests))[0]!.state).toBe('cancelled');
    expect((await ordersOf(review.reviewIssueId))[0]!.state).toBe('cancelled');
    expect((await issueRow(review.reviewIssueId)).status).toBe('cancelled');
    await expectNoEvidenceWritten(observations);

    const after = await view(issue.id);
    expect(after.blockedReasons).toEqual([]);
    expect(after.acceptBlockedReasons).toEqual([]);
    expect(after.independentReviewManualRequired).toBe(false);
    expect(after.availableActions).toEqual([]);
  });

  it('corrects an issue whose order was already cancelled, and drops the ended-order blockers', async () => {
    const world = await seedWorld();
    const { issue, order, deliveryId } = await seedSubmitted(world);
    await requestReview(deliveryId);
    expect((await view(issue.id)).acceptBlockedReasons).toContain('checks_not_passing');
    await createWorkOrdersService(testDb).cancel(order.id, ownerKey, randomUUID());

    const cancelled = await view(issue.id);
    expect(cancelled.issue.status).toBe('cancelled');
    expect(cancelled.blockedReasons).toEqual([]);
    expect(cancelled.acceptBlockedReasons).toEqual([]);
    expect(cancelled.independentReviewManualRequired).toBe(false);
    expect(cancelled.availableActions).toEqual(['mark_shipped']);

    expect((await ship(issue.id)).status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe('done');
    // History stays: the cancelled order is not rewritten.
    expect((await ordersOf(issue.id))[0]!.state).toBe('cancelled');
    const [fact] = await shippedFacts(issue.id);
    expect(fact!.payload).toMatchObject({ from: 'cancelled', to: 'done' });
    expect((await view(issue.id)).markedShipped).toBe(true);
  });

  it('makes dependents eligible and does not queue the shipped issue again', async () => {
    const world = await seedWorld();
    const { issue } = await seedOrder(world, 'held');
    const dependent = await newIssue(world, 'Dependent');
    await createIssueLinksService(testDb).createLink(issue.id, ownerKey, randomUUID(), {
      otherIssueId: dependent.id,
      relation: 'blocks',
    });
    expect(await ordersOf(dependent.id)).toEqual([]);
    const [before] = await testDb.select().from(projects);

    expect((await ship(issue.id)).status).toBe(200);
    expect((await ordersOf(dependent.id)).map((o) => o.state)).toEqual(['queued']);
    expect(await ordersOf(issue.id)).toHaveLength(1);
    const [after] = await testDb.select().from(projects);
    expect(after!.queueRevision).toBeGreaterThan(before!.queueRevision);
  });

  it('refuses without a merged pull request', async () => {
    const world = await seedWorld();
    const none = await seedOrder(world, 'held', null);
    await expectRefused(none.issue.id, /no linked pull request is known to be merged/);
    await linkPr(world, none.issue.key, 'open');
    await linkPr(world, none.issue.key, 'closed');
    await expectRefused(none.issue.id, /no linked pull request is known to be merged/);
  });

  it('refuses while a run is in progress', async () => {
    const world = await seedWorld();
    const running = await seedOrder(world, 'running');
    await expectRefused(running.issue.id, /stop it first/);
    await testDb.update(workOrders).set({ state: 'queued' }).where(eq(workOrders.id, running.order.id));
    await seedRun(world, running, 'running');
    await expectRefused(running.issue.id, /stop it first/);
  });

  it('refuses a planning parent, a QA issue and an issue already done', async () => {
    const world = await seedWorld();
    const parent = await newIssue(world, 'Parent');
    await newIssue(world, 'Child', parent.id);
    await linkPr(world, parent.key);
    await expectRefused(parent.id, /sub-issues/);

    const source = await seedOrder(world, 'held');
    const qa = await seedOrder(world, 'held');
    await testDb.insert(qaRequests).values({
      sourceIssueId: source.issue.id,
      sourceOrderId: source.order.id,
      qaIssueId: qa.issue.id,
      qaOrderId: qa.order.id,
    });
    await expectRefused(qa.issue.id, /review and QA issues/);

    expect((await ship(source.issue.id)).status).toBe(200);
    const again = await ship(source.issue.id);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already done/);
    expect(await shippedFacts(source.issue.id)).toHaveLength(1);
  });

  it('refuses issues with no open order that were not cancelled from one', async () => {
    const world = await seedWorld();
    const never = await newIssue(world, 'Never approved');
    await linkPr(world, never.key);
    await expectRefused(never.id, /no open work order/);
    await testDb.update(issues).set({ status: 'cancelled' }).where(eq(issues.id, never.id));
    await expectRefused(never.id, /no open work order/);

    const replaced = await seedOrder(world);
    await createWorkOrdersService(testDb).supersede(replaced.order.id, ownerKey, randomUUID());
    await expectRefused(replaced.issue.id, /no open work order/);
    expect((await ship(999_999)).status).toBe(404);
  });

  it('replays one requestId and refuses it for a different issue', async () => {
    const world = await seedWorld();
    const first = await seedOrder(world, 'held');
    const second = await seedOrder(world, 'held');
    const requestId = randomUUID();
    const done = await ship(first.issue.id, requestId);
    const replay = await ship(first.issue.id, requestId);
    expect(replay).toEqual(done);
    expect(await shippedFacts(first.issue.id)).toHaveLength(1);

    const mismatch = await ship(second.issue.id, requestId);
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error).toMatch(/different body/);
    expect((await issueRow(second.issue.id)).status).not.toBe('done');
  });

  it('is owner-only: no API token, no missing CSRF, no token owner key', async () => {
    const world = await seedWorld();
    const { issue } = await seedOrder(world, 'held');
    const token = `tb_${randomUUID()}`;
    const [row] = await testDb
      .insert(apiTokens)
      .values({ name: 't', tokenHash: hashToken(token) })
      .returning();
    const path = `/api/v1/work/issues/${String(issue.id)}/mark-shipped`;
    const bearer = await req('POST', path, { requestId: randomUUID() }, { authorization: `Bearer ${token}` });
    expect([401, 403]).toContain(bearer.status);
    const noCsrf = await req('POST', path, { requestId: randomUUID() }, { cookie: session.cookie });
    expect(noCsrf.status).toBe(403);
    await expect(
      createWorkOrdersService(testDb).markShipped(issue.id, `token:${String(row!.id)}`, randomUUID()),
    ).rejects.toMatchObject({ status: 403 });
    expect((await issueRow(issue.id)).status).not.toBe('done');
  });

  it('points a refused Done patch at Accept or Mark as shipped', async () => {
    const world = await seedWorld();
    const { issue, order } = await seedOrder(world, 'held');
    const live = await req('PATCH', `/api/v1/issues/${String(issue.id)}`, { status: 'done' });
    expect(live.status).toBe(409);
    expect(live.body.error).toMatch(/Accept delivery.*Mark as shipped/);
    await createWorkOrdersService(testDb).cancel(order.id, ownerKey, randomUUID());
    const ended = await req('PATCH', `/api/v1/issues/${String(issue.id)}`, { status: 'done' });
    expect(ended.status).toBe(409);
    expect(ended.body.error).toMatch(/Accept delivery.*Mark as shipped/);
  });
});
