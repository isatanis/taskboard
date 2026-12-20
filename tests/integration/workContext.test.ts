import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  agentRuns,
  agents,
  apiTokens,
  issueDecisions,
  issues as issuesTable,
  projects,
  repositories,
  users,
  workEvents,
  workOrders,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { createRunsService } from '../../src/server/services/runs.js';
import {
  createWorkContextService,
  probeMandatoryContextBudget,
} from '../../src/server/services/workContext.js';
import { WORK_PROMPT_BUDGET_BYTES } from '../../src/server/lib/contextBudget.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { ApiError } from '../../src/server/lib/errors.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type {
  AgentModelProfile,
  IssueStatus,
  WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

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

// Child issues now require an explicit strict model policy at approval
// (7A review I3, priority-independent): fixtures approving a child seed
// the matching registered profile and snapshot its tuple.
const CHILD_PROFILE: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['implement', 'research'],
};
const CHILD_EXACT_POLICY: WorkOrderSnapshot['modelPolicy'] = {
  mode: 'exact',
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
};

async function seedAgent(
  projectIds: number[],
  repoIds: number[] = [],
  modelProfile?: AgentModelProfile,
  kind: 'runner' | 'interactive' = 'runner',
) {
  const token = await seedToken(`runner-${randomUUID()}`);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: 'Runner',
    kind,
    capacity: 1,
    allowedProjectIds: projectIds,
    allowedRepositoryIds: repoIds,
    ...(modelProfile !== undefined ? { modelProfile } : {}),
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
  const created = await insertUnqueuedIssue(testDb, {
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
    const parent = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Parent plan' });
    const sibling = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Sibling task',
      parentId: parent.id,
    });
    const target = await insertUnqueuedIssue(testDb, {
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
      implementSnapshot(repo.id, { modelPolicy: CHILD_EXACT_POLICY }),
      userKey,
      randomUUID(),
    );
    const { agent, owner } = await seedAgent([project.id], [repo.id], CHILD_PROFILE);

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
    const beforeRevise = await issueRow(target.id);
    const order2 = await ordersSvc.revise(order1.id, userKey, randomUUID(), {
      feedbackMd: 'One more pass',
      expectedScopeVersion: beforeRevise.scopeVersion,
      snapshot: implementSnapshot(repo.id, { modelPolicy: CHILD_EXACT_POLICY }),
    });
    expect((await issueRow(target.id)).contextVersion).toBe(beforeRevise.contextVersion + 1);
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
    expect(ctx4.issueDecisions.find((d) => d.id === d2.id)?.historical).toBe(true);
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
    const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Big scope' });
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
      const created = await insertUnqueuedIssue(testDb, { projectId: p.id, title: 'Guided task' });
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

  it('Fix C (I4): unnamed poll quarantines an over-budget head and claims the next order; named start stays typed without holding, and retry after consolidation acquirable', async () => {
    const project = await seedProject('managed');
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const issuesSvc = createIssuesService(testDb, { now });
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const urgent = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Overflowing urgent',
      priority: 'urgent',
    });
    const healthy = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Healthy second',
      priority: 'none',
    });
    const urgentOrder = await ordersSvc.approve(
      urgent.id,
      (await issueRow(urgent.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    const healthyOrder = await ordersSvc.approve(
      healthy.id,
      (await issueRow(healthy.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    // Grow the urgent head past the mandatory budget after approval
    // (seven owner decisions at the 4 KiB cap, as in the 6A probe test).
    const decisionsSvc = createWorkContextService(testDb, { now });
    for (let i = 0; i < 7; i += 1) {
      await decisionsSvc.appendDecision(urgent.id, `user:${user.id}`, randomUUID(), {
        bodyMd: 'x'.repeat(4000),
        workOrderId: urgentOrder.id,
      });
    }
    const { agent, owner } = await seedAgent([project.id]);
    await testDb.update(agents).set({ capacity: 4 }).where(eq(agents.id, agent.id));
    const queue = createWorkQueueService(testDb, { now });

    // A NAMED start on the still-queued head refuses typed and does
    // NOT hold it (owner-initiated): state and run rows unchanged.
    const namedQueued = await queue
      .acquire(owner, { agentId: agent.id, issueKey: urgent.key, requestId: randomUUID() })
      .catch((e) => e);
    expect(namedQueued).toBeInstanceOf(ApiError);
    expect((namedQueued as ApiError).status).toBe(409);
    expect((namedQueued as ApiError).code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect((await orderRow(urgentOrder.id)).state).toBe('queued');

    // The UNNAMED poll quarantines the head durably and claims the
    // healthy second order in the same poll.
    const acq = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq.work?.orderId).toBe(healthyOrder.id);
    expect(acq.work?.issueKey).toBe(healthy.key);

    const held = await orderRow(urgentOrder.id);
    expect(held.state).toBe('held');
    expect(held.holdReason).toBe('context_budget_exceeded');
    expect(held.retryAt).toBeNull();
    expect((await issueRow(urgent.id)).status).toBe('blocked');
    expect(
      await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, urgentOrder.id)),
    ).toHaveLength(0);
    const heldEvents = (
      await testDb.select().from(workEvents).where(eq(workEvents.orderId, urgentOrder.id))
    ).filter((e) => e.kind === 'order_held');
    expect(heldEvents).toHaveLength(1);
    expect(heldEvents[0]).toMatchObject({
      reason: 'context_budget_exceeded',
      fromState: 'queued',
      toState: 'held',
    });

    // The held head surfaces in the 6A overview as held attention
    // naming the budget consolidation, never as ready.
    const overview = await createWorkOverviewService(testDb, { now }).getOverview();
    const item = overview.sections.needsAttention.items.find((i) => i.issueKey === urgent.key);
    expect(item?.attentionKind).toBe('held');
    expect(item?.summary).toContain('24 KiB');
    expect(item?.summary).toContain('consolidate');
    expect(item?.blocker).toBe('context_budget_exceeded');
    expect(overview.sections.ready.items.some((i) => i.issueKey === urgent.key)).toBe(false);

    // A named start on the HELD head still refuses typed (409) and
    // leaves the hold untouched.
    const namedHeld = await queue
      .acquire(owner, { agentId: agent.id, issueKey: urgent.key, requestId: randomUUID() })
      .catch((e) => e);
    expect(namedHeld).toBeInstanceOf(ApiError);
    expect((namedHeld as ApiError).status).toBe(409);
    expect((namedHeld as ApiError).code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect((await orderRow(urgentOrder.id)).state).toBe('held');

    // Consolidation (decisions deleted) + the existing retry path
    // re-queues the order, and re-acquisition re-probes the budget.
    await testDb.delete(issueDecisions).where(eq(issueDecisions.issueId, urgent.id));
    const retried = await ordersSvc.retry(urgentOrder.id, `user:${user.id}`, randomUUID());
    expect(retried.state).toBe('queued');
    expect(retried.holdReason).toBeNull();
    expect((await issueRow(urgent.id)).status).toBe('todo');
    const reacquired = await queue.acquire(owner, {
      agentId: agent.id,
      issueKey: urgent.key,
      requestId: randomUUID(),
    });
    expect(reacquired.work?.orderId).toBe(urgentOrder.id);
  });

  it('Fix C (I4): quarantine work per unnamed poll is bounded — remaining overflow waits for the next poll', async () => {
    // Mirrors CONTEXT_BUDGET_QUARANTINE_LIMIT_PER_POLL in workQueue.ts.
    const QUARANTINE_CAP = 5;
    const project = await seedProject('managed');
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const issuesSvc = createIssuesService(testDb, { now });
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const decisionsSvc = createWorkContextService(testDb, { now });
    const overflowing: Array<{ id: number }> = [];
    for (let i = 0; i < QUARANTINE_CAP + 2; i += 1) {
      const issue = await insertUnqueuedIssue(testDb, {
        projectId: project.id,
        title: `Overflowing ${i}`,
        priority: 'urgent',
      });
      const order = await ordersSvc.approve(
        issue.id,
        (await issueRow(issue.id)).scopeVersion,
        researchSnapshot(),
        `user:${user.id}`,
        randomUUID(),
      );
      for (let d = 0; d < 7; d += 1) {
        await decisionsSvc.appendDecision(issue.id, `user:${user.id}`, randomUUID(), {
          bodyMd: 'x'.repeat(4000),
          workOrderId: order.id,
        });
      }
      overflowing.push(order);
    }
    const healthy = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Healthy last',
      priority: 'none',
    });
    const healthyOrder = await ordersSvc.approve(
      healthy.id,
      (await issueRow(healthy.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    const { agent, owner } = await seedAgent([project.id]);
    await testDb.update(agents).set({ capacity: 4 }).where(eq(agents.id, agent.id));
    const queue = createWorkQueueService(testDb, { now });

    // Poll 1 quarantines at most the cap and returns no work rather
    // than looping over every overflowing head.
    const first = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(first.work).toBeNull();
    const statesAfterFirst = await Promise.all(overflowing.map((o) => orderRow(o.id)));
    expect(statesAfterFirst.filter((o) => o.state === 'held')).toHaveLength(QUARANTINE_CAP);
    expect(statesAfterFirst.filter((o) => o.holdReason === 'context_budget_exceeded')).toHaveLength(
      QUARANTINE_CAP,
    );
    expect((await orderRow(healthyOrder.id)).state).toBe('queued');

    // Poll 2 quarantines the rest and reaches the healthy order.
    const second = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(second.work?.orderId).toBe(healthyOrder.id);
    const statesAfterSecond = await Promise.all(overflowing.map((o) => orderRow(o.id)));
    expect(statesAfterSecond.every((o) => o.state === 'held')).toBe(true);
  });

  it('Fix G (I4 boundary): unnamed poll quarantines a head that fits as todo but not as in_progress and claims the next order in the same poll', async () => {
    // Regression for the probe/acquisition status drift: acquisition
    // transitions todo -> in_progress BEFORE rendering, and the status
    // is mandatory prompt content (7 UTF-8 bytes longer). A prompt at
    // 24570-24576 bytes as todo therefore exceeds the 24576 budget as
    // in_progress; the quarantine probe must project in_progress or
    // the head passes the probe, fails acquisition, and starves the
    // queue forever. Padding grows post-approval owner decisions
    // (mandatory, 4 KiB cap each) titrated against the builder's own
    // probe byte counts in both statuses.
    const TARGET_TODO_BYTES = WORK_PROMPT_BUDGET_BYTES - 3;
    const project = await seedProject('managed');
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const issuesSvc = createIssuesService(testDb, { now });
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const boundary = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Boundary head',
      priority: 'urgent',
    });
    const healthy = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Healthy second',
      priority: 'none',
    });
    const boundaryOrder = await ordersSvc.approve(
      boundary.id,
      (await issueRow(boundary.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    const healthyOrder = await ordersSvc.approve(
      healthy.id,
      (await issueRow(healthy.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );

    // An interactive agent: its instruction variant is the longer one
    // the probe budgets for, so probe bytes and acquisition bytes
    // differ only by the status word.
    const { agent, owner } = await seedAgent([project.id], [], undefined, 'interactive');
    await testDb.update(agents).set({ capacity: 4 }).where(eq(agents.id, agent.id));
    const queue = createWorkQueueService(testDb, { now });

    const decisionsSvc = createWorkContextService(testDb, { now });
    const probeAt = (projectedStatus: IssueStatus) =>
      probeMandatoryContextBudget(testDb, boundaryOrder.id, { projectedStatus });
    let probeTodo = await probeAt('todo');
    // Filler decisions (4000-byte bodies, ~4024 rendered bytes each)
    // until the remaining gap fits one sized decision.
    while (TARGET_TODO_BYTES - probeTodo.mandatoryBytes > 4024) {
      await decisionsSvc.appendDecision(boundary.id, `user:${user.id}`, randomUUID(), {
        bodyMd: 'x'.repeat(4000),
        workOrderId: boundaryOrder.id,
      });
      probeTodo = await probeAt('todo');
    }
    const remaining = TARGET_TODO_BYTES - probeTodo.mandatoryBytes;
    if (remaining <= 0) {
      throw new Error(
        `titration overshot before the adjustable decision: probeTodo=${probeTodo.mandatoryBytes} target=${TARGET_TODO_BYTES}`,
      );
    }
    // One adjustable decision sized to the remaining gap, then
    // supersede-corrected to the exact target: the superseded body
    // leaves the mandatory set, and the successor's rendered line
    // differs from its predecessor's only in body length and
    // decision-id digits, so one correction lands exactly (the loop
    // re-probes and guards the claim anyway).
    let adjustableBodyLength = Math.min(4000, remaining);
    let adjustable = await decisionsSvc.appendDecision(
      boundary.id,
      `user:${user.id}`,
      randomUUID(),
      { bodyMd: 'x'.repeat(adjustableBodyLength), workOrderId: boundaryOrder.id },
    );
    probeTodo = await probeAt('todo');
    for (let attempt = 0; attempt < 3 && probeTodo.mandatoryBytes !== TARGET_TODO_BYTES; attempt += 1) {
      const nextId = adjustable.id + 1;
      const digitDelta = String(nextId).length - String(adjustable.id).length;
      const bodyLength =
        adjustableBodyLength + (TARGET_TODO_BYTES - probeTodo.mandatoryBytes) - digitDelta;
      if (bodyLength < 1 || bodyLength > 4000) {
        throw new Error(
          `titration correction out of range: body=${bodyLength} probeTodo=${probeTodo.mandatoryBytes} target=${TARGET_TODO_BYTES}`,
        );
      }
      adjustable = await decisionsSvc.appendDecision(boundary.id, `user:${user.id}`, randomUUID(), {
        bodyMd: 'x'.repeat(bodyLength),
        workOrderId: boundaryOrder.id,
        supersedesId: adjustable.id,
      });
      adjustableBodyLength = bodyLength;
      probeTodo = await probeAt('todo');
    }
    const probeInProgress = await probeAt('in_progress');
    expect(probeTodo.mandatoryBytes).toBe(TARGET_TODO_BYTES);
    expect(probeTodo.mandatoryBytes).toBeGreaterThanOrEqual(WORK_PROMPT_BUDGET_BYTES - 6);
    expect(probeTodo.mandatoryBytes).toBeLessThanOrEqual(WORK_PROMPT_BUDGET_BYTES);
    expect(probeTodo.exceeds).toBe(false);
    expect(probeInProgress.mandatoryBytes).toBe(probeTodo.mandatoryBytes + 7);
    expect(probeInProgress.mandatoryBytes).toBeGreaterThan(WORK_PROMPT_BUDGET_BYTES);
    expect(probeInProgress.exceeds).toBe(true);

    // A NAMED start on the boundary head still refuses typed and does
    // NOT hold it (owner-initiated): no quarantine from this path.
    const named = await queue
      .acquire(owner, { agentId: agent.id, issueKey: boundary.key, requestId: randomUUID() })
      .catch((e) => e);
    expect(named).toBeInstanceOf(ApiError);
    expect((named as ApiError).status).toBe(409);
    expect((named as ApiError).code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect((await orderRow(boundaryOrder.id)).state).toBe('queued');

    // The UNNAMED poll quarantines the boundary head durably and
    // claims the healthy second order in the same poll.
    const acq = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq.work?.orderId).toBe(healthyOrder.id);
    expect(acq.work?.issueKey).toBe(healthy.key);

    const held = await orderRow(boundaryOrder.id);
    expect(held.state).toBe('held');
    expect(held.holdReason).toBe('context_budget_exceeded');
    expect(held.retryAt).toBeNull();
    expect((await issueRow(boundary.id)).status).toBe('blocked');
    expect(
      await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, boundaryOrder.id)),
    ).toHaveLength(0);
    const heldEvents = (
      await testDb.select().from(workEvents).where(eq(workEvents.orderId, boundaryOrder.id))
    ).filter((e) => e.kind === 'order_held');
    expect(heldEvents).toHaveLength(1);
    expect(heldEvents[0]).toMatchObject({
      reason: 'context_budget_exceeded',
      fromState: 'queued',
      toState: 'held',
    });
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

  // Review fixes (5B): every context writer must advance the version of
  // every issue whose rendered context it changes — equal `since_version`
  // must never answer unchanged after one of these writers commits.

  it('review fix 1: dependency create/delete bumps both endpoints, so neither answers unchanged', async () => {
    const { project, issue: a, user } = await approvedIssue();
    const issuesSvc = createIssuesService(testDb, { now });
    const b = await issuesSvc.createIssue({ projectId: project.id, title: 'Dependent B' });
    const c = await issuesSvc.createIssue({ projectId: project.id, title: 'Duplicate C' });
    const { agent, owner } = await seedAgent([project.id]);
    const workA = await acquireNext(owner, agent.id, a.key);
    const queue = createWorkQueueService(testDb, { now });
    const linksSvc = createIssueLinksService(testDb, { now });
    const userKey = `user:${user.id}`;

    const vA0 = (await issueRow(a.id)).contextVersion;
    const vB0 = (await issueRow(b.id)).contextVersion;
    const blocks = await linksSvc.createLink(a.id, userKey, randomUUID(), {
      otherIssueId: b.id,
      relation: 'blocks',
    });
    expect((await issueRow(a.id)).contextVersion).toBe(vA0 + 1);
    expect((await issueRow(b.id)).contextVersion).toBe(vB0 + 1);
    const refreshed = await queue.getWorkContext(owner, workA.runId, vA0);
    if ('unchanged' in refreshed) throw new Error('predecessor endpoint answered unchanged');
    expect(refreshed.dependencies).toContainEqual(
      expect.objectContaining({ otherKey: b.key, relation: 'blocks' }),
    );

    const vA1 = (await issueRow(a.id)).contextVersion;
    const vB1 = (await issueRow(b.id)).contextVersion;
    await linksSvc.deleteLink(a.id, blocks.id, userKey, randomUUID(), { confirmUnresolved: true });
    expect((await issueRow(a.id)).contextVersion).toBe(vA1 + 1);
    expect((await issueRow(b.id)).contextVersion).toBe(vB1 + 1);
    const afterDelete = await queue.getWorkContext(owner, workA.runId, vA1);
    if ('unchanged' in afterDelete) throw new Error('predecessor answered unchanged after delete');

    const vA2 = (await issueRow(a.id)).contextVersion;
    const vC0 = (await issueRow(c.id)).contextVersion;
    const duplicate = await linksSvc.createLink(c.id, userKey, randomUUID(), {
      otherIssueId: a.id,
      relation: 'duplicate_of',
    });
    expect((await issueRow(a.id)).contextVersion).toBe(vA2 + 1);
    expect((await issueRow(c.id)).contextVersion).toBe(vC0 + 1);
    const vA3 = (await issueRow(a.id)).contextVersion;
    const vC1 = (await issueRow(c.id)).contextVersion;
    await linksSvc.deleteLink(c.id, duplicate.id, userKey, randomUUID(), { confirmUnresolved: true });
    expect((await issueRow(a.id)).contextVersion).toBe(vA3 + 1);
    expect((await issueRow(c.id)).contextVersion).toBe(vC1 + 1);
  });

  it('review fix 2: repository rendered-field edits bump linked managed issues; unrendered edits do not', async () => {
    const repo = await seedRepo('repo');
    const { project, issue } = await approvedIssue({ repoId: repo.id });
    const { agent, owner } = await seedAgent([project.id], [repo.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    const queue = createWorkQueueService(testDb, { now });
    const reposSvc = createRepositoriesService(testDb);

    const v0 = (await issueRow(issue.id)).contextVersion;
    // Name renders nowhere in managed context: no bump, unchanged holds.
    await reposSvc.updateRepository(repo.id, { name: 'Renamed Repo' });
    expect((await issueRow(issue.id)).contextVersion).toBe(v0);
    expect(await queue.getWorkContext(owner, work.runId, v0)).toEqual({
      unchanged: true,
      contextVersion: v0,
    });

    // folder_hint renders in the prompt: bump same-tx, refresh shows it.
    await reposSvc.updateRepository(repo.id, { folderHint: 'repos/repo' });
    expect((await issueRow(issue.id)).contextVersion).toBe(v0 + 1);
    const refreshed = await queue.getWorkContext(owner, work.runId, v0);
    if ('unchanged' in refreshed) throw new Error('answered unchanged after repository edit');
    expect(refreshed.prompt).toContain('folder_hint: repos/repo');

    // Re-supplying the same value changes nothing rendered: no bump.
    await reposSvc.updateRepository(repo.id, { folderHint: 'repos/repo' });
    expect((await issueRow(issue.id)).contextVersion).toBe(v0 + 1);
    expect(await queue.getWorkContext(owner, work.runId, v0 + 1)).toEqual({
      unchanged: true,
      contextVersion: v0 + 1,
    });

    // A legacy issue linked to the same repo stays inert.
    const legacyProject = await seedProject('legacy', 'LG');
    const legacyIssue = await createIssuesService(testDb, { now }).createIssue({
      projectId: legacyProject.id,
      title: 'Legacy linked',
      repositoryIds: [repo.id],
    });
    await reposSvc.updateRepository(repo.id, { defaultBranch: 'develop' });
    expect((await issueRow(legacyIssue.id)).contextVersion).toBe(1);
    expect((await issueRow(issue.id)).contextVersion).toBe(v0 + 2);
  });

  it('review fix 3: family adjacency bumps parent and siblings exactly once per child writer', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const parent = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Parent P' });
    const parent2 = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Parent P2' });
    const a = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child A', parentId: parent.id });
    const b = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child B', parentId: parent.id });
    const c = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child C', parentId: parent.id });
    const e = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child E', parentId: parent2.id });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    await createWorkOrdersService(testDb, { now }).approve(
      a.id,
      (await issueRow(a.id)).scopeVersion,
      researchSnapshot({ modelPolicy: CHILD_EXACT_POLICY }),
      `user:${user.id}`,
      randomUUID(),
    );
    const { agent, owner } = await seedAgent([project.id], [], CHILD_PROFILE);
    const workA = await acquireNext(owner, agent.id, a.key);
    const queue = createWorkQueueService(testDb, { now });
    const versionOf = async (id: number) => (await issueRow(id)).contextVersion;

    // Child title edit: self (scope), parent, and every sibling +1.
    let before = {
      p: await versionOf(parent.id),
      a: await versionOf(a.id),
      b: await versionOf(b.id),
      c: await versionOf(c.id),
    };
    await issuesSvc.updateIssue(b.id, { title: 'Child B renamed' });
    expect(await versionOf(parent.id)).toBe(before.p + 1);
    expect(await versionOf(a.id)).toBe(before.a + 1);
    expect(await versionOf(b.id)).toBe(before.b + 1);
    expect(await versionOf(c.id)).toBe(before.c + 1);
    const afterTitle = await queue.getWorkContext(owner, workA.runId, before.a);
    if ('unchanged' in afterTitle) throw new Error('sibling answered unchanged after title edit');
    expect(afterTitle.prompt).toContain('Child B renamed');

    // Child status edit: transition-driven family bump, still exactly +1.
    before = { ...before, p: await versionOf(parent.id), a: await versionOf(a.id), b: await versionOf(b.id), c: await versionOf(c.id) };
    await issuesSvc.updateIssue(b.id, { status: 'todo' });
    expect(await versionOf(parent.id)).toBe(before.p + 1);
    expect(await versionOf(a.id)).toBe(before.a + 1);
    expect(await versionOf(b.id)).toBe(before.b + 1);
    expect(await versionOf(c.id)).toBe(before.c + 1);

    // Sub-create under the same parent: parent + existing siblings +1.
    before = { ...before, p: await versionOf(parent.id), a: await versionOf(a.id), b: await versionOf(b.id), c: await versionOf(c.id) };
    const d = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Child D',
      parentId: parent.id,
    });
    expect(await versionOf(parent.id)).toBe(before.p + 1);
    expect(await versionOf(a.id)).toBe(before.a + 1);
    expect(await versionOf(b.id)).toBe(before.b + 1);
    expect(await versionOf(c.id)).toBe(before.c + 1);
    expect(await versionOf(d.id)).toBe(1);

    // Move B to the other parent: B, both parents, old siblings, new sibling +1.
    const moveBefore = {
      p: await versionOf(parent.id),
      p2: await versionOf(parent2.id),
      a: await versionOf(a.id),
      b: await versionOf(b.id),
      c: await versionOf(c.id),
      d: await versionOf(d.id),
      e: await versionOf(e.id),
    };
    await issuesSvc.updateIssue(b.id, { parentId: parent2.id });
    expect(await versionOf(b.id)).toBe(moveBefore.b + 1);
    expect(await versionOf(parent.id)).toBe(moveBefore.p + 1);
    expect(await versionOf(parent2.id)).toBe(moveBefore.p2 + 1);
    expect(await versionOf(a.id)).toBe(moveBefore.a + 1);
    expect(await versionOf(c.id)).toBe(moveBefore.c + 1);
    expect(await versionOf(d.id)).toBe(moveBefore.d + 1);
    expect(await versionOf(e.id)).toBe(moveBefore.e + 1);

    // Delete C: surviving parent + remaining siblings +1; moved-away B untouched.
    const deleteBefore = {
      p: await versionOf(parent.id),
      a: await versionOf(a.id),
      b: await versionOf(b.id),
      d: await versionOf(d.id),
    };
    await issuesSvc.deleteIssue(c.id);
    expect(await versionOf(parent.id)).toBe(deleteBefore.p + 1);
    expect(await versionOf(a.id)).toBe(deleteBefore.a + 1);
    expect(await versionOf(d.id)).toBe(deleteBefore.d + 1);
    expect(await versionOf(b.id)).toBe(deleteBefore.b);

    const afterAll = await queue.getWorkContext(owner, workA.runId, deleteBefore.a);
    if ('unchanged' in afterAll) throw new Error('sibling answered unchanged after family writes');

    // Legacy family counters stay inert through the same writers.
    const legacyProject = await seedProject('legacy', 'ZZ');
    const legacyParent = await insertUnqueuedIssue(testDb, { projectId: legacyProject.id, title: 'Legacy P' });
    const legacyChild = await insertUnqueuedIssue(testDb, {
      projectId: legacyProject.id,
      title: 'Legacy child',
      parentId: legacyParent.id,
    });
    await issuesSvc.updateIssue(legacyChild.id, { title: 'Legacy child renamed' });
    expect(await versionOf(legacyParent.id)).toBe(1);
    expect(await versionOf(legacyChild.id)).toBe(1);
  });

  it('review fix 4: managed automation effects, marker, and bump commit in one transaction', async () => {
    const { project, issue } = await approvedIssue();
    const { agent, owner } = await seedAgent([project.id]);
    const work = await acquireNext(owner, agent.id, issue.key);
    const queue = createWorkQueueService(testDb, { now });
    const automationsSvc = createAutomationsService(testDb);
    await automationsSvc.createAutomation({
      name: 'note managed work',
      trigger: { type: 'agent_comment' },
      actions: [{ type: 'post_comment', bodyMd: 'AUTO-NOTE system' }],
    });

    const v0 = (await issueRow(issue.id)).contextVersion;
    const [racedRead, racedRule] = await Promise.allSettled([
      queue.getWorkContext(owner, work.runId, v0),
      automationsSvc.runForEvent({ type: 'agent_comment', issueId: issue.id, commentId: 999 }),
    ]);
    expect(racedRule.status).toBe('fulfilled');
    expect(racedRead.status).toBe('fulfilled');
    if (racedRead.status === 'fulfilled' && !('unchanged' in racedRead.value)) {
      expect(racedRead.value.prompt).toContain('AUTO-NOTE system');
    }
    // Postcondition: effects, bump, and marker are all visible together.
    expect((await issueRow(issue.id)).contextVersion).toBe(v0 + 1);
    const after = await queue.getWorkContext(owner, work.runId, v0);
    if ('unchanged' in after) throw new Error('answered unchanged after managed automation');
    expect(after.prompt).toContain('AUTO-NOTE system');
    const markers = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, issue.id));
    expect(
      markers.some((m) => m.kind === 'automation_applied'),
    ).toBe(true);
  });

  // Carried minors from the 5B review, pinned in 5C.

  it('(5C-a) priority-only edits bump the managed issue exactly once; same-value is a no-op', async () => {
    const { project, issue } = await approvedIssue();
    const { agent, owner } = await seedAgent([project.id]);
    void agent;
    const work = await acquireNext(owner, agent.id, issue.key);
    const issuesSvc = createIssuesService(testDb, { now });
    const queue = createWorkQueueService(testDb, { now });

    // Live run: priority edits stay editable under a current order and
    // are rendered in the prompt header, so the version must advance.
    const v0 = (await issueRow(issue.id)).contextVersion;
    const scope0 = (await issueRow(issue.id)).scopeVersion;
    await issuesSvc.updateIssue(issue.id, { priority: 'high' });
    const afterPriority = await issueRow(issue.id);
    expect(afterPriority.contextVersion).toBe(v0 + 1);
    expect(afterPriority.scopeVersion).toBe(scope0);
    const refreshed = await queue.getWorkContext(owner, work.runId, v0);
    if ('unchanged' in refreshed) throw new Error('answered unchanged after priority edit');
    expect(refreshed.prompt).toContain('Priority: high');

    // Re-supplying the same priority changes nothing rendered.
    await issuesSvc.updateIssue(issue.id, { priority: 'high' });
    expect((await issueRow(issue.id)).contextVersion).toBe(v0 + 1);
    expect(await queue.getWorkContext(owner, work.runId, v0 + 1)).toEqual({
      unchanged: true,
      contextVersion: v0 + 1,
    });

    // Orderless managed issues bump too; legacy issues stay inert.
    const orderless = await issuesSvc.createIssue({ projectId: project.id, title: 'Orderless' });
    await issuesSvc.updateIssue(orderless.id, { priority: 'low' });
    expect((await issueRow(orderless.id)).contextVersion).toBe(2);
    const legacyProject = await seedProject('legacy', 'LG');
    const legacyIssue = await issuesSvc.createIssue({ projectId: legacyProject.id, title: 'Legacy' });
    await issuesSvc.updateIssue(legacyIssue.id, { priority: 'low' });
    expect((await issueRow(legacyIssue.id)).contextVersion).toBe(1);
  });

  it('(5C-b/d) parent title/status edits bump children exactly once; combined child and move patches stay exactly-once', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const parent = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Parent P' });
    const parent2 = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Parent P2' });
    const a = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child A', parentId: parent.id });
    const b = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child B', parentId: parent.id });
    const c = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child C', parentId: parent.id });
    const e = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Child E', parentId: parent2.id });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    await createWorkOrdersService(testDb, { now }).approve(
      a.id,
      (await issueRow(a.id)).scopeVersion,
      researchSnapshot({ modelPolicy: CHILD_EXACT_POLICY }),
      `user:${user.id}`,
      randomUUID(),
    );
    const { agent, owner } = await seedAgent([project.id], [], CHILD_PROFILE);
    const workA = await acquireNext(owner, agent.id, a.key);
    const queue = createWorkQueueService(testDb, { now });
    const versionOf = async (id: number) => (await issueRow(id)).contextVersion;
    const snapshotVersions = async () => ({
      p: await versionOf(parent.id),
      p2: await versionOf(parent2.id),
      a: await versionOf(a.id),
      b: await versionOf(b.id),
      c: await versionOf(c.id),
      e: await versionOf(e.id),
    });

    // Parent title edit: self + every child +1 (children render the
    // parent line); the other family is untouched.
    let before = await snapshotVersions();
    await issuesSvc.updateIssue(parent.id, { title: 'Parent renamed' });
    let after = await snapshotVersions();
    expect(after.p).toBe(before.p + 1);
    expect(after.a).toBe(before.a + 1);
    expect(after.b).toBe(before.b + 1);
    expect(after.c).toBe(before.c + 1);
    expect(after.p2).toBe(before.p2);
    expect(after.e).toBe(before.e);
    const afterTitle = await queue.getWorkContext(owner, workA.runId, before.a);
    if ('unchanged' in afterTitle) throw new Error('child answered unchanged after parent title edit');
    expect(afterTitle.prompt).toContain('Parent renamed');

    // Parent status edit: self + every child +1, exactly once.
    before = await snapshotVersions();
    await issuesSvc.updateIssue(parent.id, { status: 'blocked' });
    after = await snapshotVersions();
    expect(after.p).toBe(before.p + 1);
    expect(after.a).toBe(before.a + 1);
    expect(after.b).toBe(before.b + 1);
    expect(after.c).toBe(before.c + 1);
    const afterStatus = await queue.getWorkContext(owner, workA.runId, before.a);
    if ('unchanged' in afterStatus) throw new Error('child answered unchanged after parent status edit');
    expect(afterStatus.prompt).toContain('[blocked]');

    // Parent combined title+status patch: children still +1 (not +2).
    before = await snapshotVersions();
    await issuesSvc.updateIssue(parent.id, { title: 'Parent final', status: 'todo' });
    after = await snapshotVersions();
    expect(after.p).toBe(before.p + 1);
    expect(after.a).toBe(before.a + 1);
    expect(after.b).toBe(before.b + 1);
    expect(after.c).toBe(before.c + 1);

    // Child combined title+status patch: self, parent, siblings +1 each.
    before = await snapshotVersions();
    await issuesSvc.updateIssue(b.id, { title: 'Child B renamed', status: 'todo' });
    after = await snapshotVersions();
    expect(after.b).toBe(before.b + 1);
    expect(after.p).toBe(before.p + 1);
    expect(after.a).toBe(before.a + 1);
    expect(after.c).toBe(before.c + 1);
    expect(after.p2).toBe(before.p2);
    expect(after.e).toBe(before.e);

    // Move+status patch: self, both parents, old siblings and the new
    // sibling +1 each, exactly once.
    before = await snapshotVersions();
    await issuesSvc.updateIssue(b.id, { parentId: parent2.id, status: 'blocked' });
    after = await snapshotVersions();
    expect(after.b).toBe(before.b + 1);
    expect(after.p).toBe(before.p + 1);
    expect(after.p2).toBe(before.p2 + 1);
    expect(after.a).toBe(before.a + 1);
    expect(after.c).toBe(before.c + 1);
    expect(after.e).toBe(before.e + 1);
  });

  it('(5C-c) a repository edit racing approve+acquire never leaves a stale unchanged prompt', async () => {
    const prefixes = ['RA', 'RB', 'RC'] as const;
    for (const prefix of prefixes) {
      const project = await seedProject('managed', prefix);
      const repo = await seedRepo(`repo-${prefix.toLowerCase()}`);
      const issuesSvc = createIssuesService(testDb, { now });
      // Explicitly unlinked: only the future approved snapshot names
      // the repository, so a pre-lock scan alone would miss this issue.
      const issue = await insertUnqueuedIssue(testDb, {
        projectId: project.id,
        title: `Racing ${prefix}`,
        repositoryIds: [],
      });
      const user = await seedUser(`approver-${randomUUID()}@example.com`);
      const ordersSvc = createWorkOrdersService(testDb, { now });
      const reposSvc = createRepositoriesService(testDb);
      const { agent, owner } = await seedAgent([project.id], [repo.id]);
      const queue = createWorkQueueService(testDb, { now });

      const approvePromise = ordersSvc.approve(
        issue.id,
        (await issueRow(issue.id)).scopeVersion,
        implementSnapshot(repo.id),
        `user:${user.id}`,
        randomUUID(),
      );
      const acquirePromise = approvePromise.then(() =>
        queue.acquire(owner, { agentId: agent.id, issueKey: issue.key, requestId: randomUUID() }),
      );
      const repoPromise = reposSvc.updateRepository(repo.id, { folderHint: `hints/${prefix.toLowerCase()}` });
      const [approveResult, acquireResult, repoResult] = await Promise.allSettled([
        approvePromise,
        acquirePromise,
        repoPromise,
      ]);
      expect(approveResult.status).toBe('fulfilled');
      expect(repoResult.status).toBe('fulfilled');
      expect(acquireResult.status).toBe('fulfilled');
      if (acquireResult.status !== 'fulfilled') throw new Error('acquire failed');
      const work = acquireResult.value.work;
      expect(work).not.toBeNull();

      // The invariant: either acquisition already rendered the new
      // folder hint, or the repository edit advanced the version so
      // an equal-since refresh can never answer unchanged stale.
      const refreshed = await queue.getWorkContext(owner, work!.runId, work!.contextVersion);
      if ('unchanged' in refreshed) {
        expect(work!.prompt).toContain(`folder_hint: hints/${prefix.toLowerCase()}`);
      } else {
        expect(refreshed.prompt).toContain(`folder_hint: hints/${prefix.toLowerCase()}`);
      }
    }
  });
  // Phase 5 gate fixes (I-1/I-2): PR rendered-field bumps and
  // link-neighbor bumps, exact-+1 style.

  it('(gate I-1) PR branch-only and url-only changes at the same state bump linked managed issues; title-only does not', async () => {
    const repo = await seedRepo('repo');
    const { project, issue } = await approvedIssue({ repoId: repo.id });
    const { agent, owner } = await seedAgent([project.id], [repo.id]);
    void agent;
    const work = await acquireNext(owner, agent.id, issue.key);
    const prs = createPullRequestsService(testDb);
    const queue = createWorkQueueService(testDb, { now });

    await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 7,
      title: 'Fix it',
      url: 'https://github.com/owner/repo/pull/7',
      state: 'open',
      branch: `${issue.key}-fix`,
      authorLogin: 'dev',
    });
    const v1 = (await issueRow(issue.id)).contextVersion;

    // Branch-only change at the same state: rendered in the prompt.
    await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 7,
      title: 'Fix it',
      url: 'https://github.com/owner/repo/pull/7',
      state: 'open',
      branch: `${issue.key}-renamed`,
      authorLogin: 'dev',
    });
    expect((await issueRow(issue.id)).contextVersion).toBe(v1 + 1);
    const afterBranch = await queue.getWorkContext(owner, work.runId, v1);
    if ('unchanged' in afterBranch) throw new Error('answered unchanged after PR branch change');
    expect(afterBranch.prompt).toContain(`branch: ${issue.key}-renamed`);

    // URL-only change at the same state: also rendered.
    await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 7,
      title: 'Fix it',
      url: 'https://github.com/owner/repo-renamed/pull/7',
      state: 'open',
      branch: `${issue.key}-renamed`,
      authorLogin: 'dev',
    });
    expect((await issueRow(issue.id)).contextVersion).toBe(v1 + 2);
    const afterUrl = await queue.getWorkContext(owner, work.runId, v1 + 1);
    if ('unchanged' in afterUrl) throw new Error('answered unchanged after PR url change');
    expect(afterUrl.prompt).toContain('https://github.com/owner/repo-renamed/pull/7');

    // Title-only enrichment at the same state/url/branch: not rendered
    // in the managed prompt, still no bump (5B boundary preserved).
    await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 7,
      title: 'Fix it harder',
      url: 'https://github.com/owner/repo-renamed/pull/7',
      state: 'open',
      branch: `${issue.key}-renamed`,
      authorLogin: 'dev',
    });
    expect((await issueRow(issue.id)).contextVersion).toBe(v1 + 2);
  });

  it('(gate I-1) merged mention-only managed issue bumps exactly +1 with no pr_merged activity and no status change', async () => {
    const repo = await seedRepo('repo');
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const eligible = await issuesSvc.createIssue({ projectId: project.id, title: 'Eligible', repositoryIds: [repo.id] });
    const mention = await issuesSvc.createIssue({ projectId: project.id, title: 'Mention only', repositoryIds: [repo.id] });
    const legacyProject = await seedProject('legacy', 'LG');
    const legacyMention = await issuesSvc.createIssue({ projectId: legacyProject.id, title: 'Legacy mention', repositoryIds: [repo.id] });
    const prs = createPullRequestsService(testDb);

    const pr = await prs.linkPullRequest(eligible.key, {
      repositoryId: repo.id,
      number: 9,
      title: 'Merged fix',
      url: 'https://github.com/owner/repo/pull/9',
      state: 'merged',
      branch: `${eligible.key}-fix`,
      authorLogin: 'dev',
    });
    await prs.linkPullRequest(mention.key, {
      repositoryId: repo.id,
      number: 9,
      title: 'Merged fix',
      url: 'https://github.com/owner/repo/pull/9',
      state: 'merged',
      branch: `${eligible.key}-fix`,
      authorLogin: 'dev',
    });
    await prs.linkPullRequest(legacyMention.key, {
      repositoryId: repo.id,
      number: 9,
      title: 'Merged fix',
      url: 'https://github.com/owner/repo/pull/9',
      state: 'merged',
      branch: `${eligible.key}-fix`,
      authorLogin: 'dev',
    });

    const vEligible = (await issueRow(eligible.id)).contextVersion;
    const vMention = (await issueRow(mention.id)).contextVersion;

    await prs.applyPullRequestMerged(pr.id, [eligible.key]);

    // Eligible: exactly +1 (single bump for the whole application),
    // pr_merged recorded, managed status untouched by the webhook.
    expect((await issueRow(eligible.id)).contextVersion).toBe(vEligible + 1);
    const eligibleActs = await testDb.select().from(activities).where(eq(activities.issueId, eligible.id));
    expect(eligibleActs.filter((a) => a.kind === 'pr_merged')).toHaveLength(1);
    expect((await issueRow(eligible.id)).status).toBe('backlog');

    // Mention-only managed: bumped +1 for the rendered state change,
    // but NO pr_merged activity and NO status change (1E semantics).
    const mentionRow = await issueRow(mention.id);
    expect(mentionRow.contextVersion).toBe(vMention + 1);
    expect(mentionRow.status).toBe('backlog');
    const mentionActs = await testDb.select().from(activities).where(eq(activities.issueId, mention.id));
    expect(mentionActs.filter((a) => a.kind === 'pr_merged')).toEqual([]);

    // Legacy mention-only stays inert.
    expect((await issueRow(legacyMention.id)).contextVersion).toBe(1);
  });

  it('(gate I-2) neighbor title edit bumps link endpoints exactly once (family ∩ neighbor deduped)', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const linksSvc = createIssueLinksService(testDb, { now });

    // Isolated pair (no family adjacency): X's title renders in Y's
    // dependency facts, so Y must advance when X is retitled.
    const x = await issuesSvc.createIssue({ projectId: project.id, title: 'Issue X' });
    const y = await issuesSvc.createIssue({ projectId: project.id, title: 'Issue Y' });
    await linksSvc.createLink(x.id, `user:${user.id}`, randomUUID(), {
      otherIssueId: y.id,
      relation: 'related_to',
    });
    const vX0 = (await issueRow(x.id)).contextVersion;
    const vY0 = (await issueRow(y.id)).contextVersion;
    await issuesSvc.updateIssue(x.id, { title: 'Issue X renamed' });
    expect((await issueRow(x.id)).contextVersion).toBe(vX0 + 1);
    expect((await issueRow(y.id)).contextVersion).toBe(vY0 + 1);

    // Sibling ∩ neighbor overlap: A-B are siblings AND related, so a
    // title edit reaches B through both sets — still exactly +1.
    // (No approval here: title edits under a live order are refused,
    // and this pin is about version adjacency, not a live prompt.)
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent P' });
    const a = await issuesSvc.createIssue({ projectId: project.id, title: 'Child A', parentId: parent.id });
    const b = await issuesSvc.createIssue({ projectId: project.id, title: 'Child B', parentId: parent.id });
    await linksSvc.createLink(a.id, `user:${user.id}`, randomUUID(), {
      otherIssueId: b.id,
      relation: 'related_to',
    });
    const before = {
      p: (await issueRow(parent.id)).contextVersion,
      a: (await issueRow(a.id)).contextVersion,
      b: (await issueRow(b.id)).contextVersion,
    };
    await issuesSvc.updateIssue(a.id, { title: 'Child A renamed' });
    expect((await issueRow(a.id)).contextVersion).toBe(before.a + 1);
    expect((await issueRow(b.id)).contextVersion).toBe(before.b + 1);
    expect((await issueRow(parent.id)).contextVersion).toBe(before.p + 1);
  });

  it('(gate I-2) neighbor status edit bumps the other endpoint via the transition writer', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const x = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Issue X' });
    const y = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Issue Y' });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    await createWorkOrdersService(testDb, { now }).approve(
      x.id,
      (await issueRow(x.id)).scopeVersion,
      researchSnapshot(),
      `user:${user.id}`,
      randomUUID(),
    );
    const { agent, owner } = await seedAgent([project.id]);
    const workX = await acquireNext(owner, agent.id, x.key);
    await createIssueLinksService(testDb, { now }).createLink(x.id, `user:${user.id}`, randomUUID(), {
      otherIssueId: y.id,
      relation: 'related_to',
    });
    const vX = (await issueRow(x.id)).contextVersion;
    const vY = (await issueRow(y.id)).contextVersion;

    await issuesSvc.updateIssue(y.id, { status: 'todo' });
    expect((await issueRow(y.id)).contextVersion).toBe(vY + 1);
    expect((await issueRow(x.id)).contextVersion).toBe(vX + 1);

    // The live run on X can no longer answer unchanged, and the
    // refresh shows Y's new status in its dependency facts.
    const refreshed = await createWorkQueueService(testDb, { now }).getWorkContext(owner, workX.runId, vX);
    if ('unchanged' in refreshed) throw new Error('neighbor answered unchanged after status edit');
    expect(refreshed.dependencies).toContainEqual(
      expect.objectContaining({ otherKey: y.key, otherStatus: 'todo' }),
    );
  });

  it('(gate I-2) deleting an issue bumps surviving link endpoints atomically as links cascade away', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb, { now });
    const user = await seedUser(`approver-${randomUUID()}@example.com`);
    const linksSvc = createIssueLinksService(testDb, { now });

    const a = await issuesSvc.createIssue({ projectId: project.id, title: 'To delete' });
    const b = await issuesSvc.createIssue({ projectId: project.id, title: 'Survivor' });
    await linksSvc.createLink(a.id, `user:${user.id}`, randomUUID(), {
      otherIssueId: b.id,
      relation: 'related_to',
    });
    const vB = (await issueRow(b.id)).contextVersion;
    await issuesSvc.deleteIssue(a.id);
    expect((await issueRow(b.id)).contextVersion).toBe(vB + 1);
    expect((await issueRow(b.id)).title).toBe('Survivor');

    // Parent delete cascades a sub's related_to row too: the outside
    // survivor still bumps exactly once.
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent to delete' });
    const child = await issuesSvc.createIssue({ projectId: project.id, title: 'Child of deleted', parentId: parent.id });
    const outside = await issuesSvc.createIssue({ projectId: project.id, title: 'Outside survivor' });
    await linksSvc.createLink(child.id, `user:${user.id}`, randomUUID(), {
      otherIssueId: outside.id,
      relation: 'related_to',
    });
    const vOutside = (await issueRow(outside.id)).contextVersion;
    await issuesSvc.deleteIssue(parent.id);
    expect((await issueRow(outside.id)).contextVersion).toBe(vOutside + 1);
  });

});
