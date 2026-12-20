import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import {
  agentRuns,
  apiTokens,
  deliveries,
  issues as issuesTable,
  projects,
  pullRequestMergeObservations,
  pullRequests,
  repositories,
  users,
  workEvents,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createInsightsService } from '../../src/server/services/insights.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

// Deterministic service clock: every lifecycle service below reads the
// same mutable instant, so run intervals, waits and acceptance times
// are exact.
let clockMs = T0;
const now = () => new Date(clockMs);
const atMin = (minutes: number) => {
  clockMs = T0 + minutes * MIN;
};
const atMs = (ms: number) => {
  clockMs = ms;
};

const RESEARCH_SNAPSHOT: WorkOrderSnapshot = {
  objective: 'Investigate the options',
  description: '',
  criteria: [
    { id: 'c1', text: 'First finding recorded' },
    { id: 'c2', text: 'Second finding recorded' },
  ],
  allowedRepositoryIds: [],
  requiredCapabilities: [],
  requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
  requiresHumanReview: true,
  maxAttempts: 3,
  initialBaseCommits: [],
};

function researchSubmission() {
  return {
    summary: 'Findings are ready',
    checks: [
      { criterionId: 'c1', result: 'pass' as const, evidence: 'evidence one' },
      { criterionId: 'c2', result: 'pass' as const, evidence: 'evidence two' },
    ],
    artifacts: [{ role: 'report', kind: 'report' as const, value: 'Report body' }],
  };
}

async function seedUser() {
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  return user;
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
  return project;
}

async function seedAgent(projectId: number, repoIds: number[] = [], label = 'a') {
  const raw = `tb_managed-insights-${label}-token`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `insights-${label}`, tokenHash: hashToken(raw) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: `Agent ${label}`,
    kind: 'interactive',
    capacity: 5,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: repoIds,
    capabilityLabels: [],
  });
  return { token, agent, owner: `token:${token.id}` };
}

async function makeIssue(projectId: number, title = 'Managed task') {
  const issue = await insertUnqueuedIssue(testDb, {
    projectId,
    title,
  });
  return issue;
}

async function approveIssue(
  issue: { id: number },
  userId: number,
  snapshot: WorkOrderSnapshot = RESEARCH_SNAPSHOT,
) {
  const [row] = await testDb
    .select()
    .from(issuesTable)
    .where(eq(issuesTable.id, issue.id));
  return createWorkOrdersService(testDb, { now }).approve(
    issue.id,
    row.scopeVersion,
    snapshot,
    `user:${userId}`,
    randomUUID(),
  );
}

async function acquireRun(
  owner: string,
  agentId: number,
  issueKey: string,
) {
  const acq = await createWorkQueueService(testDb, { now }).acquire(owner, {
    agentId,
    issueKey,
    requestId: randomUUID(),
  });
  expect(acq.work).not.toBeNull();
  return acq.work!;
}

async function submitRun(
  owner: string,
  runId: number,
  usage?: Parameters<
    ReturnType<typeof createDeliveriesService>['submit']
  >[3],
) {
  const result = await createDeliveriesService(testDb, { now }).submit(
    owner,
    { runId, requestId: randomUUID() },
    researchSubmission(),
    usage,
  );
  return result.deliveryId;
}

async function acceptOrder(orderId: number, deliveryId: number, userId: number) {
  await createReconcileDeliveryService(testDb, { now }).acceptDelivery({
    orderId,
    ownerKey: `user:${userId}`,
    requestId: randomUUID(),
    expectedDeliveryId: deliveryId,
  });
}

/**
 * One full accepted research cycle whose run starts at `startMs`:
 * acquire at start, submit at start+runMinutes, accept 10m later.
 * Returns the order id. The caller sets the clock before calling.
 */
async function acceptedCycle(
  owner: string,
  agentId: number,
  issue: { id: number; key: string },
  userId: number,
  runMinutes: number,
  usage?: Parameters<ReturnType<typeof createDeliveriesService>['submit']>[3],
) {
  const startMs = clockMs;
  const order = await approveIssue(issue, userId);
  const work = await acquireRun(owner, agentId, issue.key);
  atMs(startMs + runMinutes * MIN);
  const deliveryId = await submitRun(owner, work.runId, usage);
  atMs(startMs + (runMinutes + 10) * MIN);
  await acceptOrder(order.id, deliveryId, userId);
  return order;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('managed insights (6B)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    clockMs = T0;
    await truncateAll(testDb);
  });

  it('brief fixture: 5m run, 20m answer wait, 10m run, 30m review wait; reassign after acceptance keeps credit', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const { token, agent, owner } = await seedAgent(project.id);
    const issue = await makeIssue(project.id);
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const runsSvc = createRunsService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });

    atMin(0);
    const order = await approveIssue(issue, user.id);
    atMin(2);
    const work1 = await acquireRun(owner, agent.id, issue.key);
    // Acquisition captured the context size independently.
    const [run1Row] = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, work1.runId));
    expect(run1Row.contextBytes).toBe(
      Buffer.byteLength(work1.prompt, 'utf8'),
    );
    expect(run1Row.usageCostMicros).toBeNull();
    expect(run1Row.usageProvider).toBeNull();

    atMin(7);
    const question = await runsSvc.ask(
      owner,
      { runId: work1.runId, requestId: randomUUID() },
      { questionMd: 'Which timezone?', handoffMd: 'Half done.' },
    );
    atMin(27);
    await issuesSvc.answerQuestionById(issue.id, question.id, {
      answerMd: 'UTC everywhere.',
    });
    const work2 = await acquireRun(owner, agent.id, issue.key);
    atMin(37);
    const deliveryId = await submitRun(owner, work2.runId);
    atMin(67);
    await acceptOrder(order.id, deliveryId, user.id);

    // Reassign after acceptance: credit must stay with the delivering
    // attempt's agent, never the issue's current assignee.
    await issuesSvc.updateIssue(issue.id, { assigneeKind: 'user' });

    // Immutable facts, one per actual transition, in order.
    const events = await testDb
      .select()
      .from(workEvents)
      .where(eq(workEvents.issueId, issue.id))
      .orderBy(asc(workEvents.id));
    expect(events.map((e) => e.kind)).toEqual([
      'order_approved',
      'run_started',
      'question_opened',
      'question_answered',
      'run_started',
      'delivery_submitted',
      'order_accepted',
    ]);
    expect(events[2].questionId).toBe(question.id);
    expect(events[3].questionId).toBe(question.id);

    const insights = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + 8 * DAY),
    );
    const m = insights.managed;
    expect(m.coverageStart).toBe(new Date(T0).toISOString());
    expect(m.acceptedCycles).toBe(1);
    expect(m.partialHistoryAcceptedCycles).toBe(0);
    expect(m.firstPass).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(m.rework).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(m.intervention).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(m.reopen).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(m.activeTime).toEqual({
      averageMs: 15 * MIN,
      medianMs: 15 * MIN,
      sampleCount: 1,
      estimatedExpiredRunCount: 0,
    });
    expect(m.queueWait.averageMs).toBe(2 * MIN);
    expect(m.queueWait.sampleCount).toBe(1);
    expect(m.answerWait.averageMs).toBe(20 * MIN);
    expect(m.reviewWait.averageMs).toBe(30 * MIN);
    // Unpriced runs: no per-cycle cost is invented.
    expect(m.costByCurrency).toEqual([]);
    expect(m.costCoverage).toEqual({
      acceptedCycles: 1,
      fullyPricedAcceptedCycles: 0,
      mixedCurrencyAcceptedCycles: 0,
    });
    expect(m.cancelledCycles).toBe(0);
    expect(m.runOutcomes).toEqual({
      succeeded: 1,
      waitingAnswer: 1,
      failed: 0,
      expired: 0,
      cancelled: 0,
      released: 0,
    });
    expect(m.openCycles).toBe(0);
    expect(m.byAgent).toEqual([
      { agentId: agent.id, agentDisplayName: 'Agent a', acceptedCycles: 1 },
    ]);
    expect(token.id).toBeGreaterThan(0);
  });

  it('priced revision cycle: rework/intervention, cost sums all attempts; failures and cancellations stay visible', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const { agent, owner } = await seedAgent(project.id);
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const runsSvc = createRunsService(testDb, { now });

    // Cycle X: submitted, revised, resubmitted, accepted. Both runs priced USD.
    const issueX = await makeIssue(project.id, 'Revised work');
    atMin(0);
    const orderX1 = await approveIssue(issueX, user.id);
    const workX1 = await acquireRun(owner, agent.id, issueX.key);
    atMin(10);
    const deliveryX1 = await submitRun(owner, workX1.runId, {
      provider: 'acme',
      model: 'm1',
      inputTokens: 100,
      outputTokens: 50,
      promptBytes: 1234,
      durationMs: 600_000,
      costMicros: 1000,
      currency: 'USD',
      measurementSource: 'provider_reported',
    });
    atMin(20);
    const orderX2 = await ordersSvc.revise(orderX1.id, `user:${user.id}`, randomUUID(), {
      feedbackMd: 'Tighten the report',
      expectedScopeVersion: 1,
      expectedDeliveryId: deliveryX1,
      snapshot: RESEARCH_SNAPSHOT,
    });
    const workX2 = await acquireRun(owner, agent.id, issueX.key);
    atMin(30);
    const deliveryX2 = await submitRun(owner, workX2.runId, {
      costMicros: 500,
      currency: 'USD',
      measurementSource: 'provider_reported',
    });
    atMin(40);
    await acceptOrder(orderX2.id, deliveryX2, user.id);

    // The revision linkage is recorded on the replacement approval.
    const eventsX = await testDb
      .select()
      .from(workEvents)
      .where(eq(workEvents.issueId, issueX.id))
      .orderBy(asc(workEvents.id));
    const replacementApproval = eventsX.find(
      (e) => e.kind === 'order_approved' && e.orderId === orderX2.id,
    );
    expect(replacementApproval?.supersedesOrderId).toBe(orderX1.id);
    const [runX1] = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, workX1.runId));
    expect(runX1.usageCostMicros).toBe(1000);
    expect(runX1.usageCurrency).toBe('USD');

    // Cycle Y: attempt fails (held) — waste stays visible, not in accepted denom.
    const issueY = await makeIssue(project.id, 'Failing work');
    atMin(50);
    await approveIssue(issueY, user.id);
    const workY = await acquireRun(owner, agent.id, issueY.key);
    atMin(55);
    await runsSvc.release(
      owner,
      { runId: workY.runId, requestId: randomUUID() },
      'crash',
      false,
    );

    // Cycle Z: cancelled before any attempt.
    const issueZ = await makeIssue(project.id, 'Cancelled work');
    atMin(60);
    const orderZ = await approveIssue(issueZ, user.id);
    await ordersSvc.cancel(orderZ.id, `user:${user.id}`, randomUUID());

    const insights = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + 8 * DAY),
    );
    const m = insights.managed;
    expect(m.acceptedCycles).toBe(1);
    expect(m.rework).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(m.firstPass).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(m.intervention).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(m.activeTime.averageMs).toBe(20 * MIN);
    expect(m.activeTime.sampleCount).toBe(1);
    expect(m.costByCurrency).toEqual([
      {
        currency: 'USD',
        acceptedCycles: 1,
        totalCostMicros: 1500,
        costPerAcceptedCycleMicros: 1500,
      },
    ]);
    expect(m.costCoverage.fullyPricedAcceptedCycles).toBe(1);
    expect(m.cancelledCycles).toBe(1);
    expect(m.runOutcomes.failed).toBe(1);
    expect(m.runOutcomes.succeeded).toBe(2);
    // Y is held (open), Z cancelled (ended), X accepted (ended).
    expect(m.openCycles).toBe(1);
  });

  it('zero denominator: rates are null (never 0 or 1), durations null, abandoned approval is an open cycle', async () => {
    const empty = await createInsightsService(testDb).getInsights(
      '30d',
      new Date(T0 + DAY),
    );
    expect(empty.managed.coverageStart).toBeNull();
    expect(empty.managed.acceptedCycles).toBe(0);
    expect(empty.managed.firstPass).toEqual({
      numerator: 0,
      denominator: 0,
      rate: null,
    });
    expect(empty.managed.rework.rate).toBeNull();
    expect(empty.managed.intervention.rate).toBeNull();
    expect(empty.managed.reopen.rate).toBeNull();
    expect(empty.managed.activeTime).toEqual({
      averageMs: null,
      medianMs: null,
      sampleCount: 0,
      estimatedExpiredRunCount: 0,
    });
    expect(empty.managed.costByCurrency).toEqual([]);
    expect(empty.managed.byAgent).toEqual([]);

    const project = await seedProject();
    const user = await seedUser();
    const issue = await makeIssue(project.id, 'Never started');
    atMin(0);
    const order = await approveIssue(issue, user.id);
    const insights = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + DAY),
    );
    expect(insights.managed.openCycles).toBe(1);
    expect(insights.managed.acceptedCycles).toBe(0);
    expect(insights.managed.firstPass.denominator).toBe(0);

    // M3: superseding with no successor ends the chain — the cycle is
    // no longer open.
    atMin(5);
    await createWorkOrdersService(testDb, { now }).supersede(
      order.id,
      `user:${user.id}`,
      randomUUID(),
    );
    const afterSupersede = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + DAY),
    );
    expect(afterSupersede.managed.openCycles).toBe(0);

    // The managed block also serializes over HTTP unchanged. Setup
    // requires an empty users table, so drop the approver row first.
    await testDb.delete(users);
    const { createApp } = await import('../../src/server/app.js');
    const app = createApp({ db: testDb });
    const setup = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@example.com',
        password: 'correct horse battery staple',
      }),
    });
    expect(setup.status).toBe(201);
    const headers = setup.headers as Headers & {
      getSetCookie?: () => string[];
    };
    const cookie = (headers.getSetCookie?.() ?? [])
      .map((line) => line.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
    const res = await app.request('/api/v1/insights?range=all', {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentThroughput.basis).toBe('legacy_proxy');
    expect(body.managed.acceptedCycles).toBe(0);
    expect(body.managed.openCycles).toBe(0);
    expect(body.managed.firstPass).toEqual({
      numerator: 0,
      denominator: 0,
      rate: null,
    });
  });

  it('reopen rate counts only cycles with a full seven-day follow-up', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const { agent, owner } = await seedAgent(project.id);
    const issuesSvc = createIssuesService(testDb, { now });

    // A accepted Jan 1 00:10, reopened Jan 4 (within 7d).
    const issueA = await makeIssue(project.id, 'Reopened');
    atMs(T0);
    await acceptedCycle(owner, agent.id, issueA, user.id, 0);
    atMs(T0 + 3 * DAY);
    await issuesSvc.updateIssue(issueA.id, { status: 'todo' });
    const reopenEvents = await testDb
      .select()
      .from(workEvents)
      .where(eq(workEvents.issueId, issueA.id));
    expect(reopenEvents.some((e) => e.kind === 'issue_reopened')).toBe(true);

    // B accepted Jan 2, never reopened.
    const issueB = await makeIssue(project.id, 'Stable');
    atMs(T0 + DAY);
    await acceptedCycle(owner, agent.id, issueB, user.id, 0);

    // C accepted Jan 10: at Jan 11 its seven-day follow-up is incomplete.
    const issueC = await makeIssue(project.id, 'Too recent');
    atMs(T0 + 9 * DAY);
    await acceptedCycle(owner, agent.id, issueC, user.id, 0);

    const insights = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + 10 * DAY),
    );
    expect(insights.managed.acceptedCycles).toBe(3);
    expect(insights.managed.reopen).toEqual({
      numerator: 1,
      denominator: 2,
      rate: 0.5,
    });
  });

  it('window is half-open [start, end) at UTC boundaries by acceptance time', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const { agent, owner } = await seedAgent(project.id);
    const windowStart = T0; // 2026-01-01T00:00:00Z
    const windowEnd = T0 + 7 * DAY; // query "now"

    // Accepted 1ms before the window: excluded.
    const before = await makeIssue(project.id, 'Before window');
    atMs(windowStart - 1 - 10 * MIN);
    await acceptedCycle(owner, agent.id, before, user.id, 0);
    // (acceptedAt = start + 0m + 10m = windowStart - 1ms)

    // Accepted exactly at the window start: included.
    const atStart = await makeIssue(project.id, 'At window start');
    atMs(windowStart - 10 * MIN);
    await acceptedCycle(owner, agent.id, atStart, user.id, 0);
    // (acceptedAt = windowStart exactly)

    // Accepted exactly at the window end: excluded (half-open).
    const atEnd = await makeIssue(project.id, 'At window end');
    atMs(windowEnd - 10 * MIN);
    await acceptedCycle(owner, agent.id, atEnd, user.id, 0);
    // (acceptedAt = windowEnd exactly)

    const insights = await createInsightsService(testDb).getInsights(
      '7d',
      new Date(windowEnd),
    );
    expect(insights.rangeStart).toBe(new Date(windowStart).toISOString());
    expect(insights.managed.acceptedCycles).toBe(1);
    expect(insights.managed.firstPass).toEqual({
      numerator: 1,
      denominator: 1,
      rate: 1,
    });
  });

  it('partial history: pre-coverage cycles leave rate denominators but keep run-interval active time', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const { token, agent, owner } = await seedAgent(project.id);

    // Real cycle R on Jan 10 (first work event = coverage start). Its
    // run lasts 20m via a heartbeat lease renewal at +10m.
    const issueR = await makeIssue(project.id, 'Covered cycle');
    atMs(T0 + 9 * DAY);
    const orderR = await approveIssue(issueR, user.id);
    const workR = await acquireRun(owner, agent.id, issueR.key);
    atMs(T0 + 9 * DAY + 10 * MIN);
    await createRunsService(testDb, { now }).heartbeat(
      owner,
      { runId: workR.runId, requestId: randomUUID() },
    );
    atMs(T0 + 9 * DAY + 20 * MIN);
    const deliveryR = await submitRun(owner, workR.runId);
    atMs(T0 + 9 * DAY + 30 * MIN);
    await acceptOrder(orderR.id, deliveryR, user.id);

    // Directly seeded pre-coverage cycle P on Jan 1: rows only, no
    // work_events — its rates must not dilute denominators, but its
    // persisted run interval (10m) still counts toward active time.
    const issueP = await makeIssue(project.id, 'Pre-coverage cycle');
    const [issuePROW] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issueP.id));
    await testDb
      .update(issuesTable)
      .set({ status: 'done' })
      .where(eq(issuesTable.id, issueP.id));
    void issuePROW;
    const [orderP] = await testDb
      .insert(workOrders)
      .values({
        issueId: issueP.id,
        state: 'accepted',
        kind: 'research',
        scopeVersion: 1,
        snapshot: RESEARCH_SNAPSHOT,
        approvedAt: new Date(T0),
        submittedAt: new Date(T0 + 10 * MIN),
        acceptedAt: new Date(T0 + 20 * MIN),
        endedAt: new Date(T0 + 20 * MIN),
      })
      .returning();
    const [runP] = await testDb
      .insert(agentRuns)
      .values({
        orderId: orderP.id,
        issueId: issueP.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'succeeded',
        startedAt: new Date(T0),
        finishedAt: new Date(T0 + 10 * MIN),
        expiresAt: new Date(T0 + 15 * MIN),
        agentDisplayName: 'Agent a',
      })
      .returning();
    await testDb.insert(deliveries).values({
      runId: runP.id,
      orderId: orderP.id,
      scopeVersion: 1,
      summary: 'Seeded delivery',
      checks: [],
    });

    const insights = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + 20 * DAY),
    );
    const m = insights.managed;
    expect(m.coverageStart).toBe(new Date(T0 + 9 * DAY).toISOString());
    expect(m.acceptedCycles).toBe(2);
    expect(m.partialHistoryAcceptedCycles).toBe(1);
    // Only R is in the rate denominators; R is a clean first pass.
    expect(m.firstPass).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    // Active time includes both intervals: (20m + 10m) / 2.
    expect(m.activeTime.sampleCount).toBe(2);
    expect(m.activeTime.averageMs).toBe(15 * MIN);
    // Review wait is a paired-event metric: partial cycle excluded.
    expect(m.reviewWait.sampleCount).toBe(1);
    expect(m.reviewWait.averageMs).toBe(10 * MIN);
  });

  it('one accepted delivery across two PR artifacts counts once, credited to the delivering agent', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const [repo1] = await testDb
      .insert(repositories)
      .values({ name: 'One', slug: 'one', githubFullName: 'owner/one' })
      .returning();
    const [repo2] = await testDb
      .insert(repositories)
      .values({ name: 'Two', slug: 'two', githubFullName: 'owner/two' })
      .returning();
    const { agent, owner } = await seedAgent(project.id, [repo1.id, repo2.id], 'pr');
    const snapshot: WorkOrderSnapshot = {
      objective: 'Ship both parts',
      description: '',
      criteria: [{ id: 'c1', text: 'Both PRs open' }],
      allowedRepositoryIds: [repo1.id, repo2.id],
      requiredCapabilities: [],
      requiredArtifactRoles: [
        { role: 'patch-a', kind: 'pr', repositoryId: repo1.id },
        { role: 'patch-b', kind: 'pr', repositoryId: repo2.id },
      ],
      requiresHumanReview: true,
      maxAttempts: 3,
      initialBaseCommits: [],
    };
    const issue = await makeIssue(project.id, 'Two PR work');
    atMin(0);
    const order = await approveIssue(issue, user.id, snapshot);
    const work = await acquireRun(owner, agent.id, issue.key);
    atMin(10);
    const deliveriesSvc = createDeliveriesService(testDb, { now });
    const { deliveryId } = await deliveriesSvc.submit(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        summary: 'Both parts shipped',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'PRs opened' }],
        artifacts: [
          {
            role: 'patch-a', kind: 'pr',
            value: 'https://github.com/owner/one/pull/1',
            repositoryId: repo1.id, headSha: 'a'.repeat(40),
          },
          {
            role: 'patch-b', kind: 'pr',
            value: 'https://github.com/owner/two/pull/2',
            repositoryId: repo2.id, headSha: 'b'.repeat(40),
          },
        ],
      },
    );
    atMin(20);
    // Verified merge observations for both artifact PRs (as the
    // webhook would record), matching the claimed head SHAs.
    for (const [repoId, number, headSha] of [
      [repo1.id, 1, 'a'.repeat(40)],
      [repo2.id, 2, 'b'.repeat(40)],
    ] as const) {
      const [pr] = await testDb
        .select()
        .from(pullRequests)
        .where(and(eq(pullRequests.repositoryId, repoId), eq(pullRequests.number, number)));
      expect(pr).toBeDefined();
      await testDb.insert(pullRequestMergeObservations).values({
        pullRequestId: pr.id,
        headSha,
        observedAt: new Date(clockMs),
      });
    }
    await acceptOrder(order.id, deliveryId, user.id);

    const insights = await createInsightsService(testDb).getInsights(
      'all',
      new Date(T0 + DAY),
    );
    expect(insights.managed.acceptedCycles).toBe(1);
    expect(insights.managed.byAgent).toEqual([
      { agentId: agent.id, agentDisplayName: 'Agent pr', acceptedCycles: 1 },
    ]);
  });

  it('malformed usage is rejected at the boundary and never blocks a valid re-submit', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const { agent, owner } = await seedAgent(project.id);
    const issue = await makeIssue(project.id, 'Usage guard');
    atMin(0);
    await approveIssue(issue, user.id);
    const work = await acquireRun(owner, agent.id, issue.key);
    atMin(5);
    const deliveriesSvc = createDeliveriesService(testDb, { now });
    await expect(
      deliveriesSvc.submit(owner, { runId: work.runId, requestId: randomUUID() }, researchSubmission(), {
        // cost without currency/source: not a typed, priced measurement.
        costMicros: 100,
      } as never),
    ).rejects.toMatchObject({ status: 400 });
    const [run] = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, work.runId));
    expect(run.state).toBe('running');
    // A usage-free submit still succeeds and can be accepted.
    const deliveryId = await submitRun(owner, work.runId);
    expect(deliveryId).toBeGreaterThan(0);
  });
});
