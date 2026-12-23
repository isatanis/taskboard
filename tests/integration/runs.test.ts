import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import {
  agentRuns,
  apiTokens,
  comments,
  issues as issuesTable,
  projects,
  repositories,
  users,
  workOrders,
  workReceipts,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

const url = process.env.TEST_DATABASE_URL;
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const LEASE_MS = 15 * 60_000;
let nowMs = BASE_MS;
const now = () => new Date(nowMs);
function advance(ms: number) {
  nowMs += ms;
}
function resetClock() {
  nowMs = BASE_MS;
}

async function seedUser(email = 'owner@example.com') {
  const [user] = await testDb.insert(users).values({ email, passwordHash: 'hash' }).returning();
  return user;
}

async function seedToken(name = 'runner-token') {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name, tokenHash: `hash-${name}-${randomUUID()}` })
    .returning();
  return token;
}

async function seedProject(mode: 'legacy' | 'managed' | 'paused' = 'managed', keyPrefix = 'IS') {
  const [project] = await testDb
    .insert(projects)
    .values({ name: `Project ${keyPrefix}`, slug: keyPrefix.toLowerCase(), keyPrefix, executionMode: mode })
    .returning();
  return project;
}

async function seedRepo(slug = 'repo') {
  const [repo] = await testDb.insert(repositories).values({ name: 'Repo', slug }).returning();
  return repo;
}

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

/** Full fixture: managed project with one approved research order and one acquired run. */
async function acquiredRun(opts: { capacity?: number; keyPrefix?: string } = {}) {
  const project = await seedProject('managed', opts.keyPrefix ?? 'IS');
  const issuesSvc = createIssuesService(testDb, { now });
  const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Managed task' });
  const user = await seedUser(`approver-${randomUUID()}@example.com`);
  const ordersSvc = createWorkOrdersService(testDb, { now });
  const order = await ordersSvc.approve(
    issue.id,
    1,
    {
      objective: 'Investigate',
      description: '',
      criteria: [{ id: 'c1', text: 'Report written' }],
      allowedRepositoryIds: [],
      requiredCapabilities: [],
      requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
      requiresHumanReview: true,
      maxAttempts: 3,
      initialBaseCommits: [],
    },
    `user:${user.id}`,
    randomUUID(),
  );
  const token = await seedToken(`runner-${randomUUID()}`);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: 'Runner',
    kind: 'runner',
    capacity: opts.capacity ?? 1,
    allowedProjectIds: [project.id],
    allowedRepositoryIds: [],
  });
  const owner = { tokenId: token.id, tokenName: token.name };
  const queue = createWorkQueueService(testDb, { now });
  const acq = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
  expect(acq.work).not.toBeNull();
  return { project, issue, order, token, agent, owner, work: acq.work! };
}

async function runRow(runId: number) {
  const [row] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, runId));
  return row;
}
async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row;
}
async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row;
}

describe.skipIf(!url)('agent runs: leases, fencing, release and expiry (2C)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
  });

  it('heartbeat renews to now+15m and returns only deadline and version; equality expires', async () => {
    const { owner, work, order, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });

    advance(14 * 60_000 + 59_000); // 14:59
    const before = await runRow(work.runId);
    const hb = await runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() });
    expect(Object.keys(hb).sort()).toEqual(['contextVersion', 'expiresAt']);
    expect(hb.expiresAt).toBe(new Date(nowMs + LEASE_MS).toISOString());
    expect(hb.contextVersion).toBe(1); // heartbeat alone never bumps the version
    const after = await runRow(work.runId);
    expect(after.expiresAt).toEqual(new Date(nowMs + LEASE_MS));
    expect(after.heartbeatAt!.getTime()).toBeGreaterThan(before.heartbeatAt!.getTime());
    expect((await orderRow(order.id)).state).toBe('running');

    // At exactly the deadline expiry wins: renewal is refused and applied once.
    nowMs = after.expiresAt!.getTime();
    await expectApiError(
      runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() }),
      409,
    );
    const expired = await runRow(work.runId);
    expect(expired.state).toBe('expired');
    expect(expired.finishedAt).toEqual(new Date(nowMs));
    const orderAfter = await orderRow(order.id);
    expect(orderAfter.state).toBe('retry_wait');
    expect(orderAfter.consecutiveFailures).toBe(1);
    expect(orderAfter.retryAt).toEqual(new Date(nowMs + 60_000));
    expect((await issueRow(issue.id)).status).toBe('todo');
  });

  it('progress stores only the latest bounded text, bumps contextVersion, writes no comment', async () => {
    const { owner, work, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });

    const res = await runsSvc.progress(owner, { runId: work.runId, requestId: randomUUID() }, 'halfway there');
    expect(res.contextVersion).toBe(2);
    expect((await runRow(work.runId)).progressMd).toBe('halfway there');
    expect((await issueRow(issue.id)).contextVersion).toBe(2);

    const res2 = await runsSvc.progress(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      'latest text wins',
    );
    expect(res2.contextVersion).toBe(3);
    expect((await runRow(work.runId)).progressMd).toBe('latest text wins');
    expect(await testDb.select().from(comments).where(eq(comments.issueId, issue.id))).toEqual([]);

    // Over the 4,000 character bound: refused, previous text preserved.
    await expectApiError(
      runsSvc.progress(owner, { runId: work.runId, requestId: randomUUID() }, 'x'.repeat(4001)),
      400,
    );
    expect((await runRow(work.runId)).progressMd).toBe('latest text wins');
    expect((await runRow(work.runId)).state).toBe('running');
  });

  it('progress honors its request-id receipt: a retried UUID does not double-bump contextVersion', async () => {
    const { owner, work, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const requestId = randomUUID();

    const first = await runsSvc.progress(owner, { runId: work.runId, requestId }, 'checkpoint');
    expect(first.contextVersion).toBe(2);
    const replay = await runsSvc.progress(owner, { runId: work.runId, requestId }, 'checkpoint');
    expect(replay.contextVersion).toBe(2);
    expect((await issueRow(issue.id)).contextVersion).toBe(2);
    expect((await runRow(work.runId)).progressMd).toBe('checkpoint');
    const receipts = await testDb
      .select()
      .from(workReceipts)
      .where(eq(workReceipts.requestId, requestId));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].operation).toBe('report_progress');

    // Same UUID, different summary: digest conflict, no effects.
    await expectApiError(
      runsSvc.progress(owner, { runId: work.runId, requestId }, 'different text'),
      409,
    );
    expect((await issueRow(issue.id)).contextVersion).toBe(2);
    expect((await runRow(work.runId)).progressMd).toBe('checkpoint');
  });

  it('heartbeat honors its request-id receipt: a retried UUID returns the recorded deadline without re-extending', async () => {
    const { owner, work } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const requestId = randomUUID();

    const first = await runsSvc.heartbeat(owner, { runId: work.runId, requestId });
    advance(5 * 60_000);
    const replay = await runsSvc.heartbeat(owner, { runId: work.runId, requestId });
    expect(replay.expiresAt).toBe(first.expiresAt);
    expect((await runRow(work.runId)).expiresAt).toEqual(new Date(first.expiresAt));
    const receipts = await testDb
      .select()
      .from(workReceipts)
      .where(eq(workReceipts.requestId, requestId));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].operation).toBe('heartbeat_run');

    // A fresh UUID renews from the current clock as usual.
    const renewed = await runsSvc.heartbeat(owner, {
      runId: work.runId,
      requestId: randomUUID(),
    });
    expect(renewed.expiresAt).toBe(new Date(nowMs + LEASE_MS).toISOString());
  });

  it('progress at the deadline still commits expiry before refusing, and its receipt replays the refusal exactly once', async () => {
    const { owner, work, order } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const requestId = randomUUID();
    advance(LEASE_MS); // exactly at the deadline: expiry wins

    await expectApiError(runsSvc.progress(owner, { runId: work.runId, requestId }, 'too late'), 409);
    expect((await runRow(work.runId)).state).toBe('expired');
    expect((await orderRow(order.id)).consecutiveFailures).toBe(1);
    expect((await orderRow(order.id)).state).toBe('retry_wait');

    // Retrying the same logical progress cannot count the expiry twice.
    await expectApiError(runsSvc.progress(owner, { runId: work.runId, requestId }, 'too late'), 409);
    expect((await orderRow(order.id)).consecutiveFailures).toBe(1);
    const receipts = await testDb
      .select()
      .from(workReceipts)
      .where(eq(workReceipts.requestId, requestId));
    expect(receipts).toHaveLength(1);
  });

  it('fences stale owners: another token cannot heartbeat, progress or release', async () => {
    const { owner, work } = await acquiredRun();
    const strangerToken = await seedToken('stranger');
    const stranger = { tokenId: strangerToken.id, tokenName: strangerToken.name };
    const runsSvc = createRunsService(testDb, { now });
    const beforeRow = await runRow(work.runId);

    await expectApiError(runsSvc.heartbeat(stranger, { runId: work.runId, requestId: randomUUID() }), 403);
    await expectApiError(
      runsSvc.progress(stranger, { runId: work.runId, requestId: randomUUID() }, 'pwned'),
      403,
    );
    await expectApiError(
      runsSvc.release(stranger, { runId: work.runId, requestId: randomUUID() }, 'crash', true),
      403,
    );
    const afterRow = await runRow(work.runId);
    expect(afterRow.state).toBe('running');
    expect(afterRow.expiresAt).toEqual(beforeRow.expiresAt);
    expect(afterRow.progressMd).toBeNull();
    expect(afterRow.finishedAt).toBeNull();
  });

  it('revocation prevents renewal but a paused project still allows current renewals', async () => {
    const first = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });

    // Pause: admission stops, the live lease keeps renewing.
    await testDb
      .update(projects)
      .set({ executionMode: 'paused' })
      .where(eq(projects.id, first.project.id));
    advance(60_000);
    const hb = await runsSvc.heartbeat(first.owner, { runId: first.work.runId, requestId: randomUUID() });
    expect(hb.expiresAt).toBe(new Date(nowMs + LEASE_MS).toISOString());

    // Revoke: renewal refused, deadline unchanged.
    await testDb
      .update(apiTokens)
      .set({ revokedAt: new Date(nowMs) })
      .where(eq(apiTokens.id, first.token.id));
    const beforeRow = await runRow(first.work.runId);
    await expectApiError(
      runsSvc.heartbeat(first.owner, { runId: first.work.runId, requestId: randomUUID() }),
      403,
    );
    await expectApiError(
      runsSvc.progress(first.owner, { runId: first.work.runId, requestId: randomUUID() }, 'late'),
      403,
    );
    // A revoked token does nothing at all: release is refused too. The
    // work is freed by lease expiry reconciliation instead.
    await expectApiError(
      runsSvc.release(first.owner, { runId: first.work.runId, requestId: randomUUID() }, 'crash', true),
      403,
    );
    const afterRow = await runRow(first.work.runId);
    expect(afterRow.expiresAt).toEqual(beforeRow.expiresAt);
    expect(afterRow.state).toBe('running');
    expect((await orderRow(first.order.id)).state).toBe('running');
    expect((await orderRow(first.order.id)).consecutiveFailures).toBe(0);

    // Lease expiry (not the revoked token) frees the work exactly once.
    advance(LEASE_MS + 60_000);
    expect(await runsSvc.expireDue(first.project.id, 25)).toBe(1);
    expect((await runRow(first.work.runId)).state).toBe('expired');
    expect((await orderRow(first.order.id)).state).toBe('retry_wait');
    expect((await orderRow(first.order.id)).consecutiveFailures).toBe(1);
  });

  it('usage_limit release re-queues without counting a failure, even past the attempt cap', async () => {
    const { owner, work, order, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    // One more failure would hold the order.
    await testDb.update(workOrders).set({ consecutiveFailures: 2 }).where(eq(workOrders.id, order.id));

    const out = await runsSvc.release(owner, { runId: work.runId, requestId: randomUUID() }, 'usage_limit', true);
    expect(out.orderState).toBe('retry_wait');
    const run = await runRow(work.runId);
    expect(run.state).toBe('released');
    expect(run.failureCode).toBe('usage_limit');
    const orderAfter = await orderRow(order.id);
    expect(orderAfter.consecutiveFailures).toBe(2);
    expect(orderAfter.holdReason).toBeNull();
    expect(orderAfter.retryAt!.getTime() - now().getTime()).toBe(60_000);
    const issueAfter = await issueRow(issue.id);
    expect(issueAfter.status).toBe('todo');
    expect(issueAfter.assigneeKind).toBe('agent');
  });

  it('holds an order after 12 usage_limit releases in a row; another outcome or a human retry restarts the count', async () => {
    const acquired = await acquiredRun();
    const { owner, agent, order } = acquired;
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });
    let runId = acquired.work.runId;
    const release = async (reason: 'usage_limit' | 'crash') =>
      (await runsSvc.release(owner, { runId, requestId: randomUUID() }, reason, true)).orderState;
    const reacquire = async () => {
      advance(5 * 60_000);
      runId = (await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() })).work!.runId;
    };

    for (let i = 0; i < 11; i++) {
      expect(await release('usage_limit')).toBe('retry_wait');
      await reacquire();
    }
    expect(await release('crash')).toBe('retry_wait');
    await reacquire();
    for (let i = 0; i < 11; i++) {
      expect(await release('usage_limit')).toBe('retry_wait');
      await reacquire();
    }
    expect(await release('usage_limit')).toBe('held');
    expect((await orderRow(order.id)).holdReason).toBe('usage_limit_repeated');
    expect((await issueRow(acquired.issue.id)).status).toBe('blocked');

    const user = await seedUser(`retrier-${randomUUID()}@example.com`);
    await createWorkOrdersService(testDb, { now }).retry(order.id, `user:${user.id}`, randomUUID());
    await reacquire();
    expect(await release('usage_limit')).toBe('retry_wait');
  });

  it('voluntary release holds work without counting a failure; same-UUID replay is free, new-UUID duplicate conflicts', async () => {
    const { owner, work, order, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const requestId = randomUUID();

    const out = await runsSvc.release(owner, { runId: work.runId, requestId }, 'voluntary', false);
    expect(out.orderState).toBe('held');
    const run = await runRow(work.runId);
    expect(run.state).toBe('released');
    expect(run.finishedAt).not.toBeNull();
    const orderAfter = await orderRow(order.id);
    expect(orderAfter.state).toBe('held');
    expect(orderAfter.holdReason).toBe('voluntary');
    expect(orderAfter.consecutiveFailures).toBe(0);
    expect(orderAfter.retryAt).toBeNull();
    expect((await issueRow(issue.id)).status).toBe('blocked');

    // Duplicate release with the same UUID replays the recorded outcome.
    const replay = await runsSvc.release(owner, { runId: work.runId, requestId }, 'voluntary', false);
    expect(replay.orderState).toBe('held');
    expect((await orderRow(order.id)).consecutiveFailures).toBe(0);
    const receipts = await testDb.select().from(workReceipts).where(eq(workReceipts.requestId, requestId));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].operation).toBe('release_run');

    // A fresh UUID cannot release a terminal run again (no double effects).
    await expectApiError(
      runsSvc.release(owner, { runId: work.runId, requestId: randomUUID() }, 'voluntary', false),
      409,
    );
    expect((await orderRow(order.id)).consecutiveFailures).toBe(0);
    expect((await runRow(work.runId)).state).toBe('released');
  });

  it('retryable failures back off 60s then 120s, the third is held at the cap, and human retry resets failures but never the ordinal', async () => {
    const { owner, work, order, issue, agent, project } = await acquiredRun();
    const user = await seedUser('retry-human@example.com');
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });

    // Failure 1 -> retry_wait at +60s.
    const out1 = await runsSvc.release(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      'crash',
      true,
    );
    expect(out1.orderState).toBe('retry_wait');
    let orderRowNow = await orderRow(order.id);
    expect(orderRowNow.consecutiveFailures).toBe(1);
    expect(orderRowNow.retryAt).toEqual(new Date(nowMs + 60_000));
    expect(orderRowNow.holdReason).toBeNull();
    expect((await runRow(work.runId)).state).toBe('failed');
    expect((await runRow(work.runId)).failureCode).toBe('crash');
    expect((await issueRow(issue.id)).status).toBe('todo');
    expect((await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() })).work).toBeNull();

    // Failure 2 at the due instant -> retry_wait at +120s, attempt 2.
    advance(60_000);
    const acq2 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq2.work!.attempt).toBe(2);
    await runsSvc.release(owner, { runId: acq2.work!.runId, requestId: randomUUID() }, 'timeout', true);
    orderRowNow = await orderRow(order.id);
    expect(orderRowNow.consecutiveFailures).toBe(2);
    expect(orderRowNow.retryAt).toEqual(new Date(nowMs + 120_000));

    // Failure 3 -> cap exhausted: held, nothing acquirable.
    advance(120_000);
    const acq3 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq3.work!.attempt).toBe(3);
    const out3 = await runsSvc.release(
      owner,
      { runId: acq3.work!.runId, requestId: randomUUID() },
      'crash',
      true,
    );
    expect(out3.orderState).toBe('held');
    orderRowNow = await orderRow(order.id);
    expect(orderRowNow.consecutiveFailures).toBe(3);
    expect(orderRowNow.holdReason).toBe('crash');
    expect((await issueRow(issue.id)).status).toBe('blocked');
    expect((await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() })).work).toBeNull();

    // Manual retry after the cap: failures reset, ordinal continues at 4.
    const retriedOrder = await ordersSvc.retry(order.id, `user:${user.id}`, randomUUID());
    expect(retriedOrder.state).toBe('queued');
    expect(retriedOrder.consecutiveFailures).toBe(0);
    const acq4 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq4.work!.attempt).toBe(4);
    expect(acq4.work!.runId).not.toBe(acq3.work!.runId);
    const attempts = (await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id)))
      .map((r) => r.attempt)
      .sort((a, b) => a - b);
    expect(attempts).toEqual([1, 2, 3, 4]);
  });

  it('nonretryable invalid_result and workspace_uncertain failures are held immediately', async () => {
    const first = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const out = await runsSvc.release(
      first.owner,
      { runId: first.work.runId, requestId: randomUUID() },
      'invalid_result',
      false,
    );
    expect(out.orderState).toBe('held');
    expect((await runRow(first.work.runId)).state).toBe('failed');
    expect((await runRow(first.work.runId)).failureCode).toBe('invalid_result');
    const held = await orderRow(first.order.id);
    expect(held.holdReason).toBe('invalid_result');
    expect(held.consecutiveFailures).toBe(1);
    expect((await issueRow(first.issue.id)).status).toBe('blocked');
  });

  it('clamps retryable server-side: invalid_result and workspace_uncertain are held even when the caller asks to retry', async () => {
    const runsSvc = createRunsService(testDb, { now });

    const invalid = await acquiredRun({ keyPrefix: 'CI' });
    const outInvalid = await runsSvc.release(
      invalid.owner,
      { runId: invalid.work.runId, requestId: randomUUID() },
      'invalid_result',
      true,
    );
    expect(outInvalid.orderState).toBe('held');
    const invalidOrder = await orderRow(invalid.order.id);
    expect(invalidOrder.state).toBe('held');
    expect(invalidOrder.holdReason).toBe('invalid_result');
    expect(invalidOrder.retryAt).toBeNull();
    expect(invalidOrder.consecutiveFailures).toBe(1);
    expect((await issueRow(invalid.issue.id)).status).toBe('blocked');

    const workspace = await acquiredRun({ keyPrefix: 'CW' });
    const outWorkspace = await runsSvc.release(
      workspace.owner,
      { runId: workspace.work.runId, requestId: randomUUID() },
      'workspace_uncertain',
      true,
    );
    expect(outWorkspace.orderState).toBe('held');
    const workspaceOrder = await orderRow(workspace.order.id);
    expect(workspaceOrder.state).toBe('held');
    expect(workspaceOrder.holdReason).toBe('workspace_uncertain');
    expect(workspaceOrder.retryAt).toBeNull();
    expect((await runRow(workspace.work.runId)).failureCode).toBe('workspace_uncertain');
    expect((await issueRow(workspace.issue.id)).status).toBe('blocked');
  });

  it('expireDue reaps in bounded batches, counts each expiry once, and 404s unknown projects', async () => {
    const project = await seedProject('managed', 'EX');
    const issuesSvc = createIssuesService(testDb, { now });
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const user = await seedUser('exp-human@example.com');
    const runs: { runId: number; orderId: number; issueId: number }[] = [];
    for (let i = 0; i < 3; i += 1) {
      const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: `Expiring ${i}` });
      const order = await ordersSvc.approve(
        issue.id,
        1,
        {
          objective: 'Investigate',
          description: '',
          criteria: [{ id: 'c1', text: 'Report' }],
          allowedRepositoryIds: [],
          requiredCapabilities: [],
          requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
          requiresHumanReview: true,
          maxAttempts: 3,
          initialBaseCommits: [],
        },
        `user:${user.id}`,
        randomUUID(),
      );
      const token = await seedToken(`exp-${i}-${randomUUID()}`);
      const agent = await createAgentsService(testDb).registerAgent({
        tokenId: token.id,
        displayName: `Runner ${i}`,
        kind: 'runner',
        allowedProjectIds: [project.id],
      });
      const acq = await createWorkQueueService(testDb, { now }).acquire(
        { tokenId: token.id, tokenName: token.name },
        { agentId: agent.id, requestId: randomUUID() },
      );
      runs.push({ runId: acq.work!.runId, orderId: order.id, issueId: issue.id });
    }

    advance(16 * 60_000); // all three leases past deadline
    const runsSvc = createRunsService(testDb, { now });
    await expectApiError(runsSvc.expireDue(999999, 25), 404);

    const firstBatch = await runsSvc.expireDue(project.id, 2);
    expect(firstBatch).toBe(2);
    const states = await Promise.all(runs.map((r) => runRow(r.runId).then((row) => row.state)));
    expect(states.filter((s) => s === 'expired')).toHaveLength(2);
    expect(states.filter((s) => s === 'running')).toHaveLength(1);

    const secondBatch = await runsSvc.expireDue(project.id, 25);
    expect(secondBatch).toBe(1);
    for (const r of runs) {
      const orderAfter = await orderRow(r.orderId);
      expect(orderAfter.state).toBe('retry_wait');
      expect(orderAfter.consecutiveFailures).toBe(1);
      expect(orderAfter.retryAt).toEqual(new Date(nowMs + 60_000));
      expect((await issueRow(r.issueId)).status).toBe('todo');
    }

    // Duplicate reconciliation cannot consume the failure budget twice.
    expect(await runsSvc.expireDue(project.id, 25)).toBe(0);
    for (const r of runs) expect((await orderRow(r.orderId)).consecutiveFailures).toBe(1);
  });

  it('renewal racing expiry at the deadline: expiry wins exactly once', async () => {
    const { owner, work, order, project } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    nowMs = BASE_MS + LEASE_MS; // exactly at the deadline

    const settled = await Promise.allSettled([
      runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() }),
      runsSvc.expireDue(project.id, 25),
    ]);
    // Heartbeat must never succeed at/after the deadline.
    expect(settled[0].status).toBe('rejected');
    const run = await runRow(work.runId);
    expect(run.state).toBe('expired');
    const orderAfter = await orderRow(order.id);
    expect(orderAfter.consecutiveFailures).toBe(1);
    expect(orderAfter.state).toBe('retry_wait');
  });

  it('human cancellation racing a retryable failure leaves no live attempt on a cancelled order', async () => {
    const { owner, work, order, issue, project } = await acquiredRun();
    const user = await seedUser('cancel-human@example.com');
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const runsSvc = createRunsService(testDb, { now });

    const settled = await Promise.allSettled([
      ordersSvc.cancel(order.id, `user:${user.id}`, randomUUID()),
      runsSvc.release(owner, { runId: work.runId, requestId: randomUUID() }, 'crash', true),
    ]);
    // Cancellation always lands; the release either landed first (then was
    // cancelled over) or was fenced by the terminal run.
    expect((await orderRow(order.id)).state).toBe('cancelled');
    expect((await issueRow(issue.id)).status).toBe('cancelled');
    const run = await runRow(work.runId);
    expect(run.state).toBe(settled[1].status === 'fulfilled' ? 'failed' : 'cancelled');
    expect(run.finishedAt).not.toBeNull();
    const failures = (await orderRow(order.id)).consecutiveFailures;
    expect(failures).toBe(run.state === 'failed' ? 1 : 0);
    const allRuns = await testDb.select().from(agentRuns);
    expect(allRuns.every((r) => r.state !== 'running')).toBe(true);
    expect(project.executionMode).toBe('managed');
  });

  it('stale owner cannot write after transfer to a new attempt; the new owner owns the lease', async () => {
    const { owner: ownerA, work: workA, order, agent, project } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });

    // A's lease lapses; B takes attempt 2 after expiry and cooldown.
    advance(LEASE_MS + 60_000);
    expect(await runsSvc.expireDue(project.id, 25)).toBe(1);
    advance(60_000); // retry_at = reap time + 60s
    const tokenB = await seedToken('second-runner');
    const agentB = await createAgentsService(testDb).registerAgent({
      tokenId: tokenB.id,
      displayName: 'Runner B',
      kind: 'runner',
      allowedProjectIds: [project.id],
    });
    const ownerB = { tokenId: tokenB.id, tokenName: tokenB.name };
    const acqB = await queue.acquire(ownerB, { agentId: agentB.id, requestId: randomUUID() });
    expect(acqB.work!.attempt).toBe(2);
    expect(acqB.work!.runId).not.toBe(workA.runId);
    void agent;

    // Stale A writes to its own terminal attempt are fenced on every
    // operation (409: the attempt is expired and superseded by B's run);
    // a different token entirely gets the owner-mismatch refusal (403),
    // covered by the dedicated fencing test above.
    await expectApiError(
      runsSvc.heartbeat(ownerA, { runId: workA.runId, requestId: randomUUID() }),
      409,
    );
    await expectApiError(
      runsSvc.progress(ownerA, { runId: workA.runId, requestId: randomUUID() }, 'stale progress'),
      409,
    );
    await expectApiError(
      runsSvc.release(ownerA, { runId: workA.runId, requestId: randomUUID() }, 'crash', true),
      409,
    );
    await expectApiError(
      runsSvc.heartbeat(ownerA, { runId: acqB.work!.runId, requestId: randomUUID() }),
      403,
    );

    // B's attempt is untouched: still running, one counted expiry, no stale writes.
    const runB = await runRow(acqB.work!.runId);
    expect(runB.state).toBe('running');
    expect(runB.progressMd).toBeNull();
    expect((await runRow(workA.runId)).state).toBe('expired');
    expect((await orderRow(order.id)).state).toBe('running');
    expect((await orderRow(order.id)).consecutiveFailures).toBe(1);

    // B can still renew its own lease.
    const hb = await runsSvc.heartbeat(ownerB, { runId: acqB.work!.runId, requestId: randomUUID() });
    expect(hb.expiresAt).toBe(new Date(nowMs + LEASE_MS).toISOString());
  });

  it('scope mismatch fences renewals even for the owning token', async () => {
    const { owner, work, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    await testDb
      .update(issuesTable)
      .set({ scopeVersion: 99 })
      .where(eq(issuesTable.id, issue.id));
    await expectApiError(
      runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() }),
      409,
    );
    expect((await runRow(work.runId)).state).toBe('running');
  });

  it('human stop cancels the live run explicitly and fences the old owner afterwards', async () => {
    const { owner, work, order, issue } = await acquiredRun();
    const user = await seedUser('stop-human@example.com');
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const runsSvc = createRunsService(testDb, { now });

    const stopped = await ordersSvc.stop(order.id, `user:${user.id}`, randomUUID());
    expect(stopped.state).toBe('held');
    expect((await runRow(work.runId)).state).toBe('cancelled');
    await expectApiError(
      runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() }),
      409,
    );
    expect((await issueRow(issue.id)).status).toBe('blocked');
    await seedRepo('unused');
  });
});