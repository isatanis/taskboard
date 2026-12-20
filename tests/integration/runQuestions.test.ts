import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import {
  agentRuns,
  apiTokens,
  issues as issuesTable,
  issueQuestions,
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
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

const url = process.env.TEST_DATABASE_URL;
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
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

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

const RESEARCH_SNAPSHOT: WorkOrderSnapshot = {
  objective: 'Investigate',
  description: '',
  criteria: [{ id: 'c1', text: 'Report written' }],
  allowedRepositoryIds: [],
  requiredCapabilities: [],
  requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
  requiresHumanReview: true,
  maxAttempts: 3,
  initialBaseCommits: [],
};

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
    RESEARCH_SNAPSHOT,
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
  return { project, issue, order, user, token, agent, owner, work: acq.work! };
}

async function secondAgent(projectId: number) {
  const token = await seedToken(`runner2-${randomUUID()}`);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: 'Runner Two',
    kind: 'runner',
    capacity: 1,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: [],
  });
  return { token, agent, owner: { tokenId: token.id, tokenName: token.name } };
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
async function questionRow(questionId: number) {
  const [row] = await testDb.select().from(issueQuestions).where(eq(issueQuestions.id, questionId));
  return row;
}
async function openQuestions(issueId: number) {
  return testDb
    .select()
    .from(issueQuestions)
    .where(eq(issueQuestions.issueId, issueId));
}

function askInput(overrides: {
  questionMd?: string;
  options?: string[];
  recommendedDefaultMd?: string | null;
  handoffMd?: string;
} = {}) {
  return {
    questionMd: overrides.questionMd ?? 'Which timezone should the report use?',
    options: overrides.options,
    recommendedDefaultMd: overrides.recommendedDefaultMd,
    handoffMd: overrides.handoffMd ?? 'Formatter committed; timezone unresolved.',
  };
}

describe.skipIf(!url)('run-bound structured questions and handoff (2D)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
  });

  it('ask ends the attempt atomically: question bound to the run, handoff stored, order waiting_answer, issue blocked', async () => {
    const { owner, work, order, issue } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const versionBefore = (await issueRow(issue.id)).contextVersion;

    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput({
        options: ['UTC', 'Local'],
        recommendedDefaultMd: 'UTC',
        handoffMd: 'Committed the formatter; timezone handling is the open decision.',
      }),
    );
    expect(question).toMatchObject({
      status: 'open',
      runId: work.runId,
      questionMd: 'Which timezone should the report use?',
      recommendedDefaultMd: 'UTC',
      answerMd: null,
    });
    expect(question.options).toEqual(['UTC', 'Local']);

    const run = await runRow(work.runId);
    expect(run.state).toBe('waiting_answer');
    expect(run.handoffMd).toBe('Committed the formatter; timezone handling is the open decision.');
    expect(run.finishedAt).toEqual(new Date(nowMs));
    expect(run.failureCode).toBeNull();

    const orderAfter = await orderRow(order.id);
    expect(orderAfter.state).toBe('waiting_answer');
    expect(orderAfter.retryAt).toBeNull();

    const issueAfter = await issueRow(issue.id);
    expect(issueAfter.status).toBe('blocked');
    expect(issueAfter.claimedAt).toBeNull();
    expect(issueAfter.heartbeatAt).toBeNull();
    expect(issueAfter.contextVersion).toBe(versionBefore + 1);

    // The blocked transition stamps the question id like the legacy path.
    const issuesSvc = createIssuesService(testDb, { now });
    const detail = await issuesSvc.getIssueByKey(issue.key);
    const payloads = detail.timeline.flatMap((t) =>
      t.kind === 'activity' && t.activity.kind === 'status_changed' ? [t.activity.payload] : [],
    );
    expect(
      payloads.some((p) => {
        const payload = p as Record<string, unknown>;
        return (
          payload.from === 'in_progress' &&
          payload.to === 'blocked' &&
          payload.questionId === question.id &&
          payload.runId === work.runId
        );
      }),
    ).toBe(true);

    // One open question: a second ask (fresh request id) is refused and
    // nothing changes.
    await expectApiError(
      runsSvc.ask(owner, { runId: work.runId, requestId: randomUUID() }, askInput()),
      409,
    );
    expect((await openQuestions(issue.id)).filter((q) => q.status === 'open')).toHaveLength(1);
    expect((await orderRow(order.id)).state).toBe('waiting_answer');
  });

  it('ask keeps the human recommendation optional', async () => {
    const { owner, work } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { questionMd: 'Pick a path?', handoffMd: 'Explored both; need the call.' },
    );
    expect(question.recommendedDefaultMd).toBeNull();
    expect(question.options).toEqual([]);
  });

  it('ask is fenced: wrong owner and revoked token are refused, oversized or empty handoff is a 400', async () => {
    const { owner, work, token, project } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const other = await secondAgent(project.id);

    await expectApiError(
      runsSvc.ask(other.owner, { runId: work.runId, requestId: randomUUID() }, askInput()),
      403,
    );
    await expectApiError(
      runsSvc.ask(
        owner,
        { runId: work.runId, requestId: randomUUID() },
        askInput({ handoffMd: 'x'.repeat(4001) }),
      ),
      400,
    );
    await expectApiError(
      runsSvc.ask(
        owner,
        { runId: work.runId, requestId: randomUUID() },
        askInput({ handoffMd: '   ' }),
      ),
      400,
    );
    // Nothing was recorded; the lease is untouched.
    expect((await runRow(work.runId)).state).toBe('running');
    expect((await runRow(work.runId)).handoffMd).toBeNull();

    await testDb.update(apiTokens).set({ revokedAt: new Date(nowMs) }).where(eq(apiTokens.id, token.id));
    await expectApiError(
      runsSvc.ask(owner, { runId: work.runId, requestId: randomUUID() }, askInput()),
      403,
    );
    expect((await runRow(work.runId)).state).toBe('running');
  });

  it('ask honors its request-id receipt: replay returns the same question with no second effect', async () => {
    const { owner, work, issue, project } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const requestId = randomUUID();
    const versionBefore = (await issueRow(issue.id)).contextVersion;

    const first = await runsSvc.ask(owner, { runId: work.runId, requestId }, askInput());
    const replay = await runsSvc.ask(owner, { runId: work.runId, requestId }, askInput());
    expect(replay.id).toBe(first.id);
    expect(await openQuestions(issue.id)).toHaveLength(1);
    expect((await issueRow(issue.id)).contextVersion).toBe(versionBefore + 1);
    const receipts = await testDb
      .select()
      .from(workReceipts)
      .where(eq(workReceipts.requestId, requestId));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].operation).toBe('ask_question');

    // Same UUID, different body: digest conflict.
    await expectApiError(
      runsSvc.ask(
        owner,
        { runId: work.runId, requestId },
        askInput({ questionMd: 'A different question?' }),
      ),
      409,
    );

    // A different owner presenting the same UUID never receives the result.
    const other = await secondAgent(project.id);
    await expectApiError(
      runsSvc.ask(other.owner, { runId: work.runId, requestId }, askInput()),
      403,
    );
    expect(await openQuestions(issue.id)).toHaveLength(1);
  });

  it('ask at the lease deadline expires the attempt exactly once and records no question', async () => {
    const { owner, work, issue, order } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const requestId = randomUUID();
    const runBefore = await runRow(work.runId);
    nowMs = runBefore.expiresAt!.getTime(); // exactly the deadline: expiry wins

    await expectApiError(
      runsSvc.ask(owner, { runId: work.runId, requestId }, askInput()),
      409,
    );
    expect((await runRow(work.runId)).state).toBe('expired');
    expect((await orderRow(order.id)).state).toBe('retry_wait');
    expect((await orderRow(order.id)).consecutiveFailures).toBe(1);
    expect((await issueRow(issue.id)).status).toBe('todo');
    expect(await openQuestions(issue.id)).toEqual([]);

    // Replaying the UUID refuses identically without counting expiry twice.
    await expectApiError(
      runsSvc.ask(owner, { runId: work.runId, requestId }, askInput()),
      409,
    );
    expect((await orderRow(order.id)).consecutiveFailures).toBe(1);
  });

  it('timeout after a successful question changes nothing; a fresh agent after restart resumes with answer and handoff', async () => {
    const fixture = await acquiredRun();
    const { owner, work, issue, order, project } = fixture;
    const runsSvc = createRunsService(testDb, { now });
    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput({ handoffMd: 'Draft half-written; awaiting timezone call.' }),
    );
    const runAfterAsk = await runRow(work.runId);
    const failuresAfterAsk = (await orderRow(order.id)).consecutiveFailures;

    advance(2 * 60 * 60_000); // far past the original lease deadline
    await expectApiError(
      runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() }),
      409,
    );
    await expectApiError(
      runsSvc.progress(owner, { runId: work.runId, requestId: randomUUID() }, 'late progress'),
      409,
    );
    await expectApiError(
      runsSvc.release(owner, { runId: work.runId, requestId: randomUUID() }, 'timeout', true),
      409,
    );
    expect(await runsSvc.expireDue(project.id)).toBe(0);

    const runNow = await runRow(work.runId);
    expect(runNow.state).toBe('waiting_answer');
    expect(runNow.finishedAt).toEqual(runAfterAsk.finishedAt);
    expect(runNow.handoffMd).toBe('Draft half-written; awaiting timezone call.');
    expect((await orderRow(order.id)).state).toBe('waiting_answer');
    expect((await orderRow(order.id)).consecutiveFailures).toBe(failuresAfterAsk);
    expect((await questionRow(question.id)).status).toBe('open');

    // Human answers; "restart" = brand-new service instances and a new agent.
    const issuesSvc = createIssuesService(testDb, { now });
    await issuesSvc.answerQuestionById(issue.id, question.id, { answerMd: 'Use UTC everywhere.' });

    const fresh = await secondAgent(project.id);
    const freshQueue = createWorkQueueService(testDb, { now });
    const acq = await freshQueue.acquire(fresh.owner, {
      agentId: fresh.agent.id,
      requestId: randomUUID(),
    });
    expect(acq.work).not.toBeNull();
    expect(acq.work!.attempt).toBe(2);
    expect(acq.work!.prompt).toContain('Use UTC everywhere.');
    expect(acq.work!.prompt).toContain('Draft half-written; awaiting timezone call.');

    // The originating (terminal) attempt stays fenced for its old owner.
    const freshRuns = createRunsService(testDb, { now });
    await expectApiError(
      freshRuns.ask(owner, { runId: work.runId, requestId: randomUUID() }, askInput()),
      409,
    );
  });

  it('answering queues the order, resets consecutive failures, bumps contextVersion once and launches nothing', async () => {
    const { owner, work, issue, order, agent } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });

    // Two consecutive crash failures first (failures = 2, attempt 3 next).
    await runsSvc.release(owner, { runId: work.runId, requestId: randomUUID() }, 'crash', true);
    advance(60_000);
    const acq2 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq2.work!.attempt).toBe(2);
    await runsSvc.release(owner, { runId: acq2.work!.runId, requestId: randomUUID() }, 'crash', true);
    expect((await orderRow(order.id)).consecutiveFailures).toBe(2);
    advance(120_000);
    const acq3 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq3.work!.attempt).toBe(3);

    const question = await runsSvc.ask(
      owner,
      { runId: acq3.work!.runId, requestId: randomUUID() },
      askInput({ handoffMd: 'Two crashes in; asking instead of guessing.' }),
    );
    const versionBeforeAnswer = (await issueRow(issue.id)).contextVersion;
    const runsBefore = await testDb.select().from(agentRuns).where(eq(agentRuns.issueId, issue.id));

    const answered = await issuesSvc.answerQuestionById(issue.id, question.id, {
      answerMd: 'Go with UTC.',
    });
    expect(answered).toMatchObject({
      id: question.id,
      status: 'answered',
      answerMd: 'Go with UTC.',
      answeredByKind: 'user',
      runId: acq3.work!.runId,
    });

    const orderAfter = await orderRow(order.id);
    expect(orderAfter.state).toBe('queued');
    expect(orderAfter.consecutiveFailures).toBe(0);
    expect(orderAfter.retryAt).toBeNull();
    expect(orderAfter.holdReason).toBeNull();

    const issueAfter = await issueRow(issue.id);
    expect(issueAfter.status).toBe('todo');
    expect(issueAfter.assigneeKind).toBe('agent');
    expect(issueAfter.contextVersion).toBe(versionBeforeAnswer + 1);

    // Answering never launches directly: no new attempt row appeared.
    const runsAfter = await testDb.select().from(agentRuns).where(eq(agentRuns.issueId, issue.id));
    expect(runsAfter).toHaveLength(runsBefore.length);
    expect(runsAfter.every((r) => r.state !== 'running')).toBe(true);

    // A foreign question id changes nothing.
    const ctx = await issuesSvc.getIssueContext(issue.key);
    expect(ctx.lastAnsweredQuestion?.id).toBe(question.id);

    // The next attempt sees the specific answer and its handoff.
    const acq4 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq4.work!.attempt).toBe(4);
    expect(acq4.work!.prompt).toContain('Go with UTC.');
    expect(acq4.work!.prompt).toContain('Two crashes in; asking instead of guessing.');
    expect(acq4.work!.contextVersion).toBe((await issueRow(issue.id)).contextVersion);
  });

  it('two question cycles keep prior answers in order on later attempts', async () => {
    const { owner, work, issue, agent } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });

    const q1 = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput({ questionMd: 'First decision?', handoffMd: 'HANDOFF-ONE' }),
    );
    await issuesSvc.answerQuestionById(issue.id, q1.id, { answerMd: 'ANSWER-ONE' });

    const acq2 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq2.work!.prompt).toContain('ANSWER-ONE');
    expect(acq2.work!.prompt).toContain('HANDOFF-ONE');

    const q2 = await runsSvc.ask(
      owner,
      { runId: acq2.work!.runId, requestId: randomUUID() },
      askInput({ questionMd: 'Second decision?', handoffMd: 'HANDOFF-TWO' }),
    );
    await issuesSvc.answerQuestionById(issue.id, q2.id, { answerMd: 'ANSWER-TWO' });

    const acq3 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    const prompt = acq3.work!.prompt;
    expect(prompt).toContain('ANSWER-ONE');
    expect(prompt).toContain('ANSWER-TWO');
    expect(prompt).toContain('HANDOFF-ONE');
    expect(prompt).toContain('HANDOFF-TWO');
    expect(prompt.indexOf('ANSWER-ONE')).toBeLessThan(prompt.indexOf('ANSWER-TWO'));
    expect(prompt.indexOf('HANDOFF-ONE')).toBeLessThan(prompt.indexOf('HANDOFF-TWO'));
  });

  it('two different answerers race: exactly one answer wins', async () => {
    const { owner, work, issue, order } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });
    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput(),
    );
    const versionBefore = (await issueRow(issue.id)).contextVersion;

    const settled = await Promise.allSettled([
      issuesSvc.answerQuestionById(issue.id, question.id, { answerMd: 'Caller A answer' }),
      issuesSvc.answerQuestionById(issue.id, question.id, { answerMd: 'Caller B answer' }),
    ]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].status === 'rejected' && rejected[0].reason).toMatchObject({ status: 404 });

    const stored = await questionRow(question.id);
    expect(stored.status).toBe('answered');
    expect(['Caller A answer', 'Caller B answer']).toContain(stored.answerMd);
    expect((await issueRow(issue.id)).contextVersion).toBe(versionBefore + 1);
    expect((await orderRow(order.id)).state).toBe('queued');
    expect((await issueRow(issue.id)).status).toBe('todo');
  });

  it('human cancellation around answering never resurrects work', async () => {
    const { owner, work, issue, order, user, agent } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });
    const ordersSvc = createWorkOrdersService(testDb, { now });

    // Cancel first (sequential): the question is withdrawn and answering
    // it afterwards is a no-op refusal.
    const q1 = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput(),
    );
    await ordersSvc.cancel(order.id, `user:${user.id}`, randomUUID());
    expect((await questionRow(q1.id)).status).toBe('withdrawn');
    expect((await orderRow(order.id)).state).toBe('cancelled');
    expect((await issueRow(issue.id)).status).toBe('cancelled');
    await expectApiError(
      issuesSvc.answerQuestionById(issue.id, q1.id, { answerMd: 'too late' }),
      404,
    );
    const empty = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(empty.work).toBeNull();

    // Fresh fixture: cancellation racing the answer lands in exactly one
    // consistent final state (cancelled either way, never queued/running).
    resetClock();
    await truncateAll(testDb);
    const fixture2 = await acquiredRun();
    const runsSvc2 = createRunsService(testDb, { now });
    const issuesSvc2 = createIssuesService(testDb, { now });
    const ordersSvc2 = createWorkOrdersService(testDb, { now });
    const q2 = await runsSvc2.ask(
      fixture2.owner,
      { runId: fixture2.work.runId, requestId: randomUUID() },
      askInput(),
    );
    const settled = await Promise.allSettled([
      issuesSvc2.answerQuestionById(fixture2.issue.id, q2.id, { answerMd: 'race answer' }),
      ordersSvc2.cancel(fixture2.order.id, `user:${fixture2.user.id}`, randomUUID()),
    ]);
    for (const result of settled) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(ApiError);
        expect([404, 409]).toContain((result.reason as ApiError).status);
      }
    }
    const finalOrder = await orderRow(fixture2.order.id);
    const finalIssue = await issueRow(fixture2.issue.id);
    const finalQuestion = await questionRow(q2.id);
    const liveRuns = (await testDb.select().from(agentRuns)).filter((r) => r.state === 'running');
    expect(liveRuns).toEqual([]);
    if (finalQuestion.status === 'answered') {
      // Answer landed first; the subsequent cancel still ends the work.
      expect(finalOrder.state).toBe('cancelled');
      expect(finalIssue.status).toBe('cancelled');
    } else {
      expect(finalQuestion.status).toBe('withdrawn');
      expect(finalOrder.state).toBe('cancelled');
      expect(finalIssue.status).toBe('cancelled');
    }
  });

  it('an unrelated comment does not resume waiting work', async () => {
    const { owner, work, issue, order } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });
    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput(),
    );

    await issuesSvc.addComment(issue.id, { authorKind: 'user', bodyMd: 'Just noting progress.' });
    await issuesSvc.addComment(issue.id, { authorKind: 'agent', bodyMd: 'Still waiting.' });

    expect((await orderRow(order.id)).state).toBe('waiting_answer');
    expect((await issueRow(issue.id)).status).toBe('blocked');
    expect((await questionRow(question.id)).status).toBe('open');

    // The real answer still works afterwards.
    await issuesSvc.answerQuestionById(issue.id, question.id, { answerMd: 'UTC it is.' });
    expect((await orderRow(order.id)).state).toBe('queued');
  });

  it('held path carries the handoff to the next attempt; supersede never substitutes a stale answer', async () => {
    const { owner, work, issue, order, user, agent } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });
    const ordersSvc = createWorkOrdersService(testDb, { now });

    // Stop while waiting: question withdrawn (no answer), order held.
    const q1 = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput({ questionMd: 'Held at the decision?', handoffMd: 'HANDOFF-HELD' }),
    );
    await ordersSvc.stop(order.id, `user:${user.id}`, randomUUID());
    expect((await orderRow(order.id)).state).toBe('held');
    expect((await questionRow(q1.id)).status).toBe('withdrawn');
    await expectApiError(
      issuesSvc.answerQuestionById(issue.id, q1.id, { answerMd: 'withdrawn, no resume' }),
      404,
    );

    // Human retry: the next attempt still sees the carried handoff.
    await ordersSvc.retry(order.id, `user:${user.id}`, randomUUID());
    const acq2 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq2.work!.attempt).toBe(2);
    expect(acq2.work!.prompt).toContain('HANDOFF-HELD');

    // Now answer a fresh question on this order, then supersede it.
    const q2 = await runsSvc.ask(
      owner,
      { runId: acq2.work!.runId, requestId: randomUUID() },
      askInput({ questionMd: 'Superseded decision?', handoffMd: 'HANDOFF-OLD-SCOPE' }),
    );
    await issuesSvc.answerQuestionById(issue.id, q2.id, { answerMd: 'ANSWER-OLD-SCOPE' });
    await ordersSvc.supersede(order.id, `user:${user.id}`, randomUUID());
    expect((await orderRow(order.id)).state).toBe('superseded');
    expect((await issueRow(issue.id)).status).toBe('backlog');

    // Approve a fresh revision and run it: the old answer must not leak
    // into the new scope's prompt.
    const freshOrder = await ordersSvc.approve(
      issue.id,
      (await issueRow(issue.id)).scopeVersion,
      RESEARCH_SNAPSHOT,
      `user:${user.id}`,
      randomUUID(),
    );
    const acq3 = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq3.work!.orderId).toBe(freshOrder.id);
    expect(acq3.work!.prompt).not.toContain('ANSWER-OLD-SCOPE');
    expect(acq3.work!.prompt).not.toContain('Superseded decision?');
    // The carried handoff is scoped to the CURRENT order (3A fix): the
    // superseded attempt's handoff must not leak into the fresh revision.
    expect(acq3.work!.prompt).not.toContain('HANDOFF-OLD-SCOPE');
  });

  it('an answer against a stale scope version is refused and changes nothing', async () => {
    const { owner, work, issue, order } = await acquiredRun();
    const runsSvc = createRunsService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });
    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      askInput(),
    );

    // Scope moved under the waiting order (seeded drift).
    await testDb
      .update(issuesTable)
      .set({ scopeVersion: (await issueRow(issue.id)).scopeVersion + 1 })
      .where(eq(issuesTable.id, issue.id));

    await expectApiError(
      issuesSvc.answerQuestionById(issue.id, question.id, { answerMd: 'stale-scope answer' }),
      409,
    );
    expect((await questionRow(question.id)).status).toBe('open');
    expect((await orderRow(order.id)).state).toBe('waiting_answer');
    expect((await issueRow(issue.id)).status).toBe('blocked');
  });

  it('legacy ask/answer semantics are unchanged for legacy projects, and legacy ask stays refused on managed issues', async () => {
    const legacyProject = await seedProject('legacy', 'LG');
    const issuesSvc = createIssuesService(testDb, { now });
    const legacyIssue = await issuesSvc.createIssue({
      projectId: legacyProject.id,
      title: 'Legacy task',
    });
    await expectApiError(issuesSvc.claimIssue(legacyIssue.key), 409);
    const legacyQ = await issuesSvc.askQuestion(legacyIssue.key, {
      questionMd: 'Legacy decision?',
    });
    expect(legacyQ.runId).toBeNull();
    expect((await issueRow(legacyIssue.id)).status).toBe('blocked');

    const answered = await issuesSvc.answerQuestionById(legacyIssue.id, legacyQ.id, {
      answerMd: 'Legacy answer',
    });
    expect(answered).toMatchObject({ status: 'answered', answerMd: 'Legacy answer', runId: null });
    expect((await issueRow(legacyIssue.id)).status).toBe('todo');

    // Managed issues refuse the unscoped legacy ask (2B guard intact).
    const fixture = await acquiredRun({ keyPrefix: 'MG' });
    await expectApiError(
      issuesSvc.askQuestion(fixture.issue.key, { questionMd: 'Unscoped?' }),
      409,
    );
  });
});
