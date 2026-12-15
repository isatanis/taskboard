import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  apiTokens,
  issues as issuesTable,
  projects,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkContextService } from '../../src/server/services/workContext.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
let nowMs = BASE_MS;
const now = () => new Date(nowMs);
function resetClock() {
  nowMs = BASE_MS;
}

const PREV_COMMIT = '0123456789abcdef0123456789abcdef01234567';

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
    .values({
      name: `Project ${keyPrefix}`,
      slug: `${keyPrefix.toLowerCase()}-${randomUUID().slice(0, 8)}`,
      keyPrefix,
      executionMode: mode,
    })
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

function implementSnapshot(repoId: number, overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: 'Because it matters',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'commit-evidence', kind: 'commit', repositoryId: repoId }],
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

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row;
}

async function seedAgent(projectIds: number[], repoIds: number[] = []) {
  const token = await seedToken(`runner-${randomUUID()}`);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: 'Runner',
    kind: 'runner',
    capacity: 1,
    allowedProjectIds: projectIds,
    allowedRepositoryIds: repoIds,
  });
  return { token, agent, owner: { tokenId: token.id, tokenName: token.name } };
}

/** Managed project + approved issue (no run yet), with a human approver. */
async function approvedIssue(opts: {
  repoId?: number;
  snapshot?: WorkOrderSnapshot;
  title?: string;
  descriptionMd?: string;
  acceptanceCriteriaMd?: string;
  parentId?: number;
  keyPrefix?: string;
} = {}) {
  const project = await seedProject('managed', opts.keyPrefix ?? 'IS');
  const issuesSvc = createIssuesService(testDb, { now });
  const created = await issuesSvc.createIssue({
    projectId: project.id,
    title: opts.title ?? 'Managed task',
    descriptionMd: opts.descriptionMd ?? 'Issue body',
    acceptanceCriteriaMd: opts.acceptanceCriteriaMd ?? 'Issue acceptance',
    repositoryIds: opts.repoId !== undefined ? [opts.repoId] : undefined,
    ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
  });
  const user = await seedUser(`approver-${randomUUID()}@example.com`);
  const ordersSvc = createWorkOrdersService(testDb, { now });
  const snapshot =
    opts.snapshot ?? (opts.repoId !== undefined ? implementSnapshot(opts.repoId) : researchSnapshot());
  const order = await ordersSvc.approve(
    created.id,
    (await issueRow(created.id)).scopeVersion,
    snapshot,
    `user:${user.id}`,
    randomUUID(),
  );
  return { project, issue: created, user, order };
}

async function acquireNext(owner: { tokenId: number; tokenName: string }, agentId: number, issueKey?: string) {
  const queue = createWorkQueueService(testDb, { now });
  const acq = await queue.acquire(owner, {
    agentId,
    ...(issueKey !== undefined ? { issueKey } : {}),
    requestId: randomUUID(),
  });
  expect(acq.work).not.toBeNull();
  return acq.work!;
}

/** One ask+answer cycle starting from a live work; returns the next work. */
async function askAndAnswer(
  owner: { tokenId: number; tokenName: string },
  agentId: number,
  work: { runId: number },
  input: { questionMd: string; answerMd: string; handoffMd: string },
) {
  const runsSvc = createRunsService(testDb, { now });
  const question = await runsSvc.ask(
    owner,
    { runId: work.runId, requestId: randomUUID() },
    { questionMd: input.questionMd, handoffMd: input.handoffMd },
  );
  await createIssuesService(testDb, { now }).answerQuestionById(
    (await testDb.select().from(agentRuns).where(eq(agentRuns.id, work.runId)))[0].issueId,
    question.id,
    { answerMd: input.answerMd },
  );
  return acquireNext(owner, agentId);
}

describe.skipIf(!url)('versioned bounded work context (5B)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
  });

  it('bounds the prompt under 100 comments while current decisions, handoff and criteria survive', async () => {
    const repo = await seedRepo();
    const projectsSvc = createProjectsService(testDb);
    const ctxSvc = createWorkContextService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });

    // Parent + sibling fixtures (family facts ride along in the context).
    const project = await seedProject('managed');
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent plan' });
    const sibling = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Sibling task',
      parentId: parent.id,
    });
    const target = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Target task',
      descriptionMd: 'Target body',
      acceptanceCriteriaMd: 'Target acceptance',
      repositoryIds: [repo.id],
      parentId: parent.id,
    });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const userKey = `user:${user.id}`;

    const guidance = await projectsSvc.appendGuidance(project.id, userKey, randomUUID(), 'GUIDANCE-REV-1 use tabs');
    expect(guidance.revision).toBe(1);

    const ordersSvc = createWorkOrdersService(testDb, { now });
    const order1 = await ordersSvc.approve(
      target.id,
      (await issueRow(target.id)).scopeVersion,
      implementSnapshot(repo.id),
      userKey,
      randomUUID(),
    );
    const { agent, owner } = await seedAgent([project.id], [repo.id]);

    // Two answered questions across attempts on the same order.
    const work1 = await acquireNext(owner, agent.id, target.key);
    expect(work1.orderId).toBe(order1.id);
    const work2 = await askAndAnswer(owner, agent.id, work1, {
      questionMd: 'Which output format?',
      answerMd: 'OUTPUT_CSV_ONLY',
      handoffMd: 'HANDOFF-ONE formatter done',
    });
    const work3 = await askAndAnswer(owner, agent.id, work2, {
      questionMd: 'Which timezone?',
      answerMd: 'SECOND-DECISION use UTC',
      handoffMd: 'HANDOFF-TWO timezone unresolved',
    });

    // A superseded explicit decision on the current scope.
    const d1 = await ctxSvc.appendDecision(target.id, userKey, randomUUID(), {
      bodyMd: 'Use spaces for indentation',
    });
    const d2 = await ctxSvc.appendDecision(target.id, userKey, randomUUID(), {
      bodyMd: 'Use tabs for indentation',
      supersedesId: d1.id,
    });
    expect(d2.supersedesId).toBe(d1.id);

    // 100 comments of chatter must never evict current decisions/criteria.
    for (let i = 0; i < 100; i += 1) {
      await issuesSvc.addComment(target.id, {
        authorKind: 'user',
        bodyMd: `comment-${i} ${'x'.repeat(280)}`,
      });
    }

    const queue = createWorkQueueService(testDb, { now });
    const ctx3 = await queue.getWorkContext(owner, work3.runId);
    if ('unchanged' in ctx3) throw new Error('expected a full context');
    expect(Buffer.byteLength(ctx3.prompt, 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(ctx3.prompt).toContain('OUTPUT_CSV_ONLY');
    expect(ctx3.prompt).toContain('SECOND-DECISION use UTC');
    expect(ctx3.prompt).toContain('It works');
    expect(ctx3.prompt).toContain('Use tabs for indentation');
    expect(ctx3.prompt).toContain('Use spaces for indentation');
    expect(ctx3.prompt).toContain('historical');
    expect(ctx3.prompt).toContain('HANDOFF-TWO');
    expect(ctx3.prompt).toContain('GUIDANCE-REV-1');
    expect(ctx3.prompt).toContain('comment-99');
    expect(ctx3.prompt).not.toContain('comment-0 ');
    expect(ctx3.omittedHistory.comments).toBeGreaterThan(0);
    expect(ctx3.decisions.map((d) => d.answerMd)).toEqual([
      'OUTPUT_CSV_ONLY',
      'SECOND-DECISION use UTC',
    ]);
    expect(ctx3.family.siblings.map((s) => s.key)).toContain(sibling.key);
    expect(ctx3.issueDecisions.find((d) => d.id === d1.id)?.historical).toBe(true);
    expect(ctx3.issueDecisions.find((d) => d.id === d2.id)?.historical).toBe(false);

    // Predecessor delivery on this order, then an owner revision creates
    // the next order: its fresh session must see the previous commit and
    // the surviving explicit decision without any timeline read, while
    // the superseded order's Q&A stays scoped out (2D/3A invariant).
    await createDeliveriesService(testDb, { now }).submit(
      owner,
      { runId: work3.runId, requestId: randomUUID() },
      {
        summary: 'Committed the export',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'tests green' }],
        artifacts: [
          { role: 'commit-evidence', kind: 'commit', value: PREV_COMMIT, repositoryId: repo.id },
        ],
      },
    );
    const order2 = await ordersSvc.revise(order1.id, userKey, randomUUID(), {
      feedbackMd: 'One more pass',
      expectedScopeVersion: (await issueRow(target.id)).scopeVersion,
      snapshot: implementSnapshot(repo.id),
    });
    const work4 = await acquireNext(owner, agent.id, target.key);
    expect(work4.orderId).toBe(order2.id);
    expect(Buffer.byteLength(work4.prompt, 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(work4.prompt).toContain(PREV_COMMIT);
    expect(work4.prompt).toContain('Use tabs for indentation');
    expect(work4.prompt).not.toContain('OUTPUT_CSV_ONLY');

    const ctx4 = await queue.getWorkContext(owner, work4.runId);
    if ('unchanged' in ctx4) throw new Error('expected a full context');
    expect(ctx4.knownGoodCommits).toContainEqual(
      expect.objectContaining({ commitSha: PREV_COMMIT, source: 'commit_artifact' }),
    );
    expect(ctx4.decisions).toEqual([]);
    expect(ctx4.issueDecisions.find((d) => d.id === d2.id)?.historical).toBe(false);
  });

  it('since_version: equal is unchanged on both checked paths, old or future is a full refresh, heartbeat never bumps', async () => {
    const { project, issue } = await approvedIssue();
    const { agent, owner } = await seedAgent([project.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    const queue = createWorkQueueService(testDb, { now });
    const runsSvc = createRunsService(testDb, { now });

    expect(await queue.getWorkContext(owner, work.runId, work.contextVersion)).toEqual({
      unchanged: true,
      contextVersion: work.contextVersion,
    });

    // Heartbeat returns the current version without advancing it.
    const beat = await runsSvc.heartbeat(owner, { runId: work.runId, requestId: randomUUID() });
    expect(beat.contextVersion).toBe(work.contextVersion);
    expect(await queue.getWorkContext(owner, work.runId, work.contextVersion)).toEqual({
      unchanged: true,
      contextVersion: work.contextVersion,
    });

    // Progress advances the version; old and future versions refresh fully.
    const progressed = await runsSvc.progress(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      'Halfway there',
    );
    expect(progressed.contextVersion).toBe(work.contextVersion + 1);
    const stale = await queue.getWorkContext(owner, work.runId, work.contextVersion);
    if ('unchanged' in stale) throw new Error('expected a full refresh for an old version');
    expect(stale.runId).toBe(work.runId);
    expect(stale.contextVersion).toBe(progressed.contextVersion);
    const future = await queue.getWorkContext(owner, work.runId, progressed.contextVersion + 999);
    if ('unchanged' in future) throw new Error('expected a full refresh for a future version');
    expect(future.contextVersion).toBe(progressed.contextVersion);
    expect(await queue.getWorkContext(owner, work.runId, progressed.contextVersion)).toEqual({
      unchanged: true,
      contextVersion: progressed.contextVersion,
    });

    // The authenticated caller check runs on the unchanged path too:
    // a non-owner (and then a revoked owner) learns nothing from equality.
    const other = await seedAgent([project.id]);
    const notOwner = await queue
      .getWorkContext(other.owner, work.runId, progressed.contextVersion)
      .catch((e) => e);
    expect(notOwner).toBeInstanceOf(ApiError);
    expect((notOwner as ApiError).status).toBe(403);
    expect((notOwner as ApiError).code).toBe('NOT_OWNER');

    await testDb
      .update(apiTokens)
      .set({ revokedAt: new Date(nowMs) })
      .where(eq(apiTokens.id, owner.tokenId));
    const revoked = await queue
      .getWorkContext(owner, work.runId, progressed.contextVersion)
      .catch((e) => e);
    expect(revoked).toBeInstanceOf(ApiError);
    expect((revoked as ApiError).status).toBe(403);
  });

  it('an equal-version query racing a decision commit never returns stale-unchanged after the commit', async () => {
    const { project, issue, user } = await approvedIssue();
    const { agent, owner } = await seedAgent([project.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    const queue = createWorkQueueService(testDb, { now });
    const ctxSvc = createWorkContextService(testDb, { now });

    const [racedRead, racedDecision] = await Promise.allSettled([
      queue.getWorkContext(owner, work.runId, work.contextVersion),
      ctxSvc.appendDecision(issue.id, `user:${user.id}`, randomUUID(), {
        bodyMd: 'CONCURRENT-DECISION land after the read',
      }),
    ]);
    expect(racedDecision.status).toBe('fulfilled');
    expect(racedRead.status).toBe('fulfilled');
    if (racedRead.status === 'fulfilled' && !('unchanged' in racedRead.value)) {
      // A full refresh that won the lock race after the commit carries it.
      expect(racedRead.value.prompt).toContain('CONCURRENT-DECISION');
    }
    // Postcondition (the real invariant): once the decision has committed,
    // the same since_version can never answer unchanged again.
    const after = await queue.getWorkContext(owner, work.runId, work.contextVersion);
    if ('unchanged' in after) throw new Error('stale unchanged after the decision committed');
    expect(after.prompt).toContain('CONCURRENT-DECISION');
    expect(after.contextVersion).toBe(work.contextVersion + 1);
  });

  it('approval rejects an oversized required snapshot with field-specific guidance', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const issue = await issuesSvc.createIssue({ projectId: project.id, title: 'Big scope' });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const ordersSvc = createWorkOrdersService(testDb, { now });

    const err = await expectApiError(
      ordersSvc.approve(
        issue.id,
        1,
        researchSnapshot({ objective: '\u754c'.repeat(9000) }),
        `user:${user.id}`,
        randomUUID(),
      ),
      409,
    );
    expect(err.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(err.message).toContain('objective');
    expect(err.message).toContain('24 KiB');

    // Combined fields: neither field alone busts the budget, together they do.
    await createProjectsService(testDb).appendGuidance(
      project.id,
      `user:${user.id}`,
      randomUUID(),
      'G'.repeat(16000),
    );
    const combined = await expectApiError(
      ordersSvc.approve(
        issue.id,
        1,
        researchSnapshot({ objective: 'o'.repeat(9000) }),
        `user:${user.id}`,
        randomUUID(),
      ),
      409,
    );
    expect(combined.message).toContain('projectGuidanceBodyMd');

    // Nothing was approved by the failed attempts; a fitting snapshot works.
    expect(await testDb.select().from(workOrders).where(eq(workOrders.issueId, issue.id))).toHaveLength(0);
    const order = await ordersSvc.approve(
      issue.id,
      1,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    expect(order.state).toBe('queued');
  });

  it('pins the newest guidance revision into the snapshot and never swaps it mid-order', async () => {
    const projectsSvc = createProjectsService(testDb);
    const { project, issue, user, order } = await (async () => {
      const p = await seedProject('managed');
      const u = await seedUser(`approver-${randomUUID()}@example.com`);
      const rev1 = await projectsSvc.appendGuidance(p.id, `user:${u.id}`, randomUUID(), 'GUIDANCE-ONE');
      expect(rev1.revision).toBe(1);
      const issuesSvc = createIssuesService(testDb, { now });
      const created = await issuesSvc.createIssue({ projectId: p.id, title: 'Guided task' });
      const ord = await createWorkOrdersService(testDb, { now }).approve(
        created.id,
        1,
        researchSnapshot(),
        `user:${u.id}`,
        randomUUID(),
      );
      return { project: p, issue: created, user: u, order: ord };
    })();
    const { agent, owner } = await seedAgent([project.id]);

    const rev2 = await projectsSvc.appendGuidance(project.id, `user:${user.id}`, randomUUID(), 'GUIDANCE-TWO');
    expect(rev2.revision).toBe(2);
    const listed = await projectsSvc.listGuidance(project.id, `user:${user.id}`);
    expect(listed.map((g) => [g.revision, g.bodyMd])).toEqual([
      [1, 'GUIDANCE-ONE'],
      [2, 'GUIDANCE-TWO'],
    ]);

    // The live order keeps revision 1 pinned from its snapshot.
    const work1 = await acquireNext(owner, agent.id, issue.key);
    expect(work1.orderId).toBe(order.id);
    expect(work1.prompt).toContain('GUIDANCE-ONE');
    expect(work1.prompt).not.toContain('GUIDANCE-TWO');
    const queue = createWorkQueueService(testDb, { now });
    const ctx1 = await queue.getWorkContext(owner, work1.runId);
    if ('unchanged' in ctx1) throw new Error('expected a full context');
    expect(ctx1.guidance).toEqual({ revision: 1, bodyMd: 'GUIDANCE-ONE' });

    // A superseding order pins the newest revision instead.
    const ordersSvc = createWorkOrdersService(testDb, { now });
    await ordersSvc.supersede(order.id, `user:${user.id}`, randomUUID());
    const order2 = await ordersSvc.approve(
      issue.id,
      (await issueRow(issue.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    expect(order2.snapshot.projectGuidanceRevision).toBe(2);
    const work2 = await acquireNext(owner, agent.id, issue.key);
    expect(work2.prompt).toContain('GUIDANCE-TWO');
    expect(work2.prompt).not.toContain('GUIDANCE-ONE');

    // Token owners can never append guidance.
    const tokenErr = await expectApiError(
      projectsSvc.appendGuidance(project.id, `token:${owner.tokenId}`, randomUUID(), 'GUIDANCE-EVIL'),
      403,
    );
    expect(tokenErr.message).toContain('human');
  });

  it('records reviewed decisions (owner origin and question-linked) with supersession validation', async () => {
    const { project, issue, user } = await approvedIssue();
    const ctxSvc = createWorkContextService(testDb, { now });
    const userKey = `user:${user.id}`;

    const ownerDecision = await ctxSvc.appendDecision(issue.id, userKey, randomUUID(), {
      bodyMd: 'Prefer the simple schema',
    });
    expect(ownerDecision).toMatchObject({
      issueId: issue.id,
      sourceKind: 'owner',
      questionId: null,
      supersedesId: null,
      scopeVersion: (await issueRow(issue.id)).scopeVersion,
    });

    const { agent, owner } = await seedAgent([project.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    const runsSvc = createRunsService(testDb, { now });
    const question = await runsSvc.ask(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { questionMd: 'Which schema?', handoffMd: 'HANDOFF-Q' },
    );
    await createIssuesService(testDb, { now }).answerQuestionById(issue.id, question.id, {
      answerMd: 'The simple one',
    });
    const reviewed = await ctxSvc.appendDecision(issue.id, userKey, randomUUID(), {
      bodyMd: 'Reviewed: the simple schema wins',
      questionId: question.id,
    });
    expect(reviewed.sourceKind).toBe('question');
    expect(reviewed.questionId).toBe(question.id);
    expect(reviewed.workOrderId).not.toBeNull();

    // It rides into the next attempt on the same order.
    const next = await acquireNext(owner, agent.id, issue.key);
    expect(next.prompt).toContain('Reviewed: the simple schema wins');

    // Cross-issue references and double supersession are refused.
    const other = await approvedIssue({ keyPrefix: 'ZZ' });
    await expectApiError(
      ctxSvc.appendDecision(other.issue.id, userKey, randomUUID(), {
        bodyMd: 'Wrong issue question',
        questionId: question.id,
      }),
      409,
    );
    await expectApiError(
      ctxSvc.appendDecision(issue.id, userKey, randomUUID(), {
        bodyMd: 'Wrong issue supersede',
        supersedesId: ownerDecision.id + 999_999,
      }),
      409,
    );
    const successor = await ctxSvc.appendDecision(issue.id, userKey, randomUUID(), {
      bodyMd: 'Prefer the simple schema, updated',
      supersedesId: ownerDecision.id,
    });
    expect(successor.supersedesId).toBe(ownerDecision.id);
    await expectApiError(
      ctxSvc.appendDecision(issue.id, userKey, randomUUID(), {
        bodyMd: 'Double supersede',
        supersedesId: ownerDecision.id,
      }),
      409,
    );

    // Token owners can never record decisions.
    await expectApiError(
      ctxSvc.appendDecision(issue.id, `token:${owner.tokenId}`, randomUUID(), { bodyMd: 'EVIL' }),
      403,
    );
  });

  it('returns a typed budget hold instead of truncating when required decisions outgrow the budget', async () => {
    const { project, issue, order } = await approvedIssue();
    const { agent, owner } = await seedAgent([project.id]);
    let work = await acquireNext(owner, agent.id, issue.key);
    const queue = createWorkQueueService(testDb, { now });

    let held: unknown = null;
    for (let cycle = 0; cycle < 15 && held === null; cycle += 1) {
      const runsSvc = createRunsService(testDb, { now });
      const question = await runsSvc.ask(
        owner,
        { runId: work.runId, requestId: randomUUID() },
        { questionMd: `Decision ${cycle}?`, handoffMd: `handoff ${cycle}` },
      );
      await createIssuesService(testDb, { now }).answerQuestionById(issue.id, question.id, {
        answerMd: `ANSWER-${cycle} ${'x'.repeat(2900)}`,
      });
      try {
        work = await acquireNext(owner, agent.id, issue.key);
      } catch (err) {
        held = err;
      }
    }
    expect(held).toBeInstanceOf(ApiError);
    const heldErr = held as ApiError;
    expect(heldErr.status).toBe(409);
    expect(heldErr.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(heldErr.message).toContain('Consolidate');

    // The hold is fail-closed: the order stays queued and no run was
    // created for the refused attempt.
    expect((await orderRow(order.id)).state).toBe('queued');
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.issueId, issue.id));
    expect(runs.some((r) => r.state === 'running')).toBe(false);
    void queue;
  });

  it('PR state-only updates advance contextVersion; unchanged redeliveries do not', async () => {
    const repo = await seedRepo('repo');
    const { project, issue } = await approvedIssue({ repoId: repo.id });
    const { agent, owner } = await seedAgent([project.id], [repo.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    const prs = createPullRequestsService(testDb);
    const queue = createWorkQueueService(testDb, { now });
    const url7 = 'https://github.com/owner/repo/pull/7';
    const base = {
      repositoryId: repo.id,
      number: 7,
      title: 'Fix it',
      url: url7,
      branch: `${issue.key}-fix`,
      authorLogin: 'dev',
    } as const;

    const version0 = (await issueRow(issue.id)).contextVersion;
    await prs.linkPullRequest(issue.key, { ...base, state: 'open' });
    const version1 = (await issueRow(issue.id)).contextVersion;
    expect(version1).toBe(version0 + 1);

    // Title-only enrichment at the same state: no context movement.
    await prs.upsertGithubPullRequest({ ...base, title: 'Fix it harder', state: 'open' });
    expect((await issueRow(issue.id)).contextVersion).toBe(version1);

    // State-only change open -> closed: movement, and a since_version
    // refresh shows the new state without any timeline read.
    await prs.upsertGithubPullRequest({ ...base, state: 'closed' });
    const version2 = (await issueRow(issue.id)).contextVersion;
    expect(version2).toBe(version1 + 1);
    const refreshed = await queue.getWorkContext(owner, work.runId, version1);
    if ('unchanged' in refreshed) throw new Error('expected a full refresh after the PR state change');
    expect(refreshed.prompt).toContain('[closed]');
    expect(refreshed.pullRequests[0]?.state).toBe('closed');

    // Identical redelivery: no movement, equal version answers unchanged.
    await prs.upsertGithubPullRequest({ ...base, state: 'closed' });
    expect((await issueRow(issue.id)).contextVersion).toBe(version2);
    expect(await queue.getWorkContext(owner, work.runId, version2)).toEqual({
      unchanged: true,
      contextVersion: version2,
    });
  });

  it('truncates huge multi-byte issue text at code-point boundaries inside the byte budget', async () => {
    const { project, issue } = await approvedIssue({
      descriptionMd: '\u754c'.repeat(20_000),
      acceptanceCriteriaMd: '\u{1f600}'.repeat(5_000),
    });
    const { agent, owner } = await seedAgent([project.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    expect(Buffer.byteLength(work.prompt, 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(work.prompt).toContain('\u754c\u754c\u754c');
    expect(work.prompt).not.toContain('\ufffd');
    expect(Buffer.from(work.prompt, 'utf8').toString('utf8')).toBe(work.prompt);
  });

  it('serves guidance and decisions through the owner-only work routes with CSRF', async () => {
    const app = createApp({ db: testDb });
    const setup = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'route-owner@example.com', password: 'correct horse battery staple' }),
    });
    expect(setup.status).toBe(201);
    const combined = setup.headers.get('set-cookie') ?? '';
    const cookieOf = (name: string) => {
      const match = new RegExp(`${name}=([^;]+)`).exec(combined);
      return match?.[1] ?? '';
    };
    const cookie = `tb_session=${cookieOf('tb_session')}; tb_csrf=${cookieOf('tb_csrf')}`;
    const csrf = cookieOf('tb_csrf');
    const [sessionUser] = await testDb.select().from(users);
    expect(sessionUser).toBeDefined();

    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const issue = await issuesSvc.createIssue({ projectId: project.id, title: 'Route task' });

    const unauthenticated = await app.request(`/api/v1/work/projects/${project.id}/guidance`);
    expect(unauthenticated.status).toBe(401);

    const noCsrf = await app.request(`/api/v1/work/projects/${project.id}/guidance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ requestId: randomUUID(), bodyMd: 'GUIDANCE-ROUTE' }),
    });
    expect(noCsrf.status).toBe(403);

    const created = await app.request(`/api/v1/work/projects/${project.id}/guidance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify({ requestId: randomUUID(), bodyMd: 'GUIDANCE-ROUTE' }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { revision: number; bodyMd: string };
    expect(createdBody).toMatchObject({ revision: 1, bodyMd: 'GUIDANCE-ROUTE' });

    const listed = await app.request(`/api/v1/work/projects/${project.id}/guidance`, {
      headers: { cookie },
    });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as unknown[]).length).toBe(1);

    const decision = await app.request(`/api/v1/work/issues/${issue.id}/decisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify({ requestId: randomUUID(), bodyMd: 'DECISION-ROUTE' }),
    });
    expect(decision.status).toBe(201);
    const decisionBody = (await decision.json()) as { bodyMd: string; sourceKind: string };
    expect(decisionBody).toMatchObject({ bodyMd: 'DECISION-ROUTE', sourceKind: 'owner' });

    const decisions = await app.request(`/api/v1/work/issues/${issue.id}/decisions`, {
      headers: { cookie },
    });
    expect(decisions.status).toBe(200);
    expect(((await decisions.json()) as unknown[]).length).toBe(1);
  });
});
