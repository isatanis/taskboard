import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import {
  activities,
  agentRuns,
  agents,
  apiTokens,
  issues as issuesTable,
  projects,
  repositories,
  users,
  workOrders,
  workReceipts,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createSkillPacksService } from '../../src/server/services/skillPacks.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';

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

async function seedProject(mode: 'legacy' | 'managed' | 'paused', keyPrefix = 'IS') {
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

function implementSnapshot(repoId: number, overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: 'Because it matters',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'pr', kind: 'pr', repositoryId: repoId }],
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

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

/** Seed managed project + issue approved at the current fake-clock instant. */
async function approvedIssue(opts: {
  title: string;
  mode?: 'managed' | 'paused';
  keyPrefix?: string;
  repoId?: number;
  priority?: 'urgent' | 'high' | 'medium' | 'low' | 'none';
  snapshot?: WorkOrderSnapshot;
  project?: typeof projects.$inferSelect;
}) {
  const project = opts.project ?? (await seedProject(opts.mode ?? 'managed', opts.keyPrefix ?? 'IS'));
  const issuesSvc = createIssuesService(testDb, { now });
  const created = await insertUnqueuedIssue(testDb, {
    projectId: project.id,
    title: opts.title,
    priority: opts.priority ?? 'none',
    repositoryIds: opts.repoId !== undefined ? [opts.repoId] : undefined,
  });
  const user = await seedUser(`approver-${randomUUID()}@example.com`);
  const ordersSvc = createWorkOrdersService(testDb, { now });
  const snapshot =
    opts.snapshot ?? (opts.repoId !== undefined ? implementSnapshot(opts.repoId) : researchSnapshot());
  const order = await ordersSvc.approve(created.id, 1, snapshot, `user:${user.id}`, randomUUID());
  return { project, issue: created, order };
}

async function seedAgent(opts: {
  projectIds: number[];
  repoIds?: number[];
  capabilities?: string[];
  capacity?: number;
  enabled?: boolean;
  tokenName?: string;
  displayName?: string;
}) {
  const token = await seedToken(opts.tokenName ?? `tok-${randomUUID()}`);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: opts.displayName ?? 'Runner',
    kind: 'runner',
    enabled: opts.enabled ?? true,
    capacity: opts.capacity ?? 1,
    allowedProjectIds: opts.projectIds,
    allowedRepositoryIds: opts.repoIds ?? [],
    capabilityLabels: opts.capabilities ?? [],
  });
  return { token, agent, owner: { tokenId: token.id, tokenName: token.name } };
}

describe.skipIf(!url)('work queue acquisition (2C)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
  });

  it('acquires auto-queued backlog work', async () => {
    const project = await seedProject('managed', 'BQ');
    const issuesSvc = createIssuesService(testDb, { now });
    const issue = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Ready from backlog',
    });
    expect(issue.status).toBe('backlog');
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });
    const claimed = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(claimed.work?.issueKey).toBe(issue.key);
    const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
    expect(row?.status).toBe('in_progress');
    expect(row?.assigneeKind).toBe('agent');
  });

  it('acquires eligible work atomically: running attempt, projections, receipt, prompt', async () => {
    const repo = await seedRepo();
    const { project, issue, order } = await approvedIssue({
      title: 'Export filtered results',
      repoId: repo.id,
      snapshot: implementSnapshot(repo.id, {
        initialBaseCommits: [{ repositoryId: repo.id, commitSha: 'abc123' }],
      }),
    });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], repoIds: [repo.id] });
    const queue = createWorkQueueService(testDb, { now });

    const acq = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq.work).not.toBeNull();
    const work = acq.work!;
    expect(work.issueKey).toBe(issue.key);
    expect(work.orderId).toBe(order.id);
    expect(work.attempt).toBe(1);
    expect(work.scopeVersion).toBe(1);
    expect(work.contextVersion).toBe(1);
    expect(work.expiresAt).toBe(new Date(BASE_MS + 15 * 60_000).toISOString());
    expect(work.repositories).toEqual([
      { id: repo.id, slug: 'repo', defaultBranch: 'main', baseSha: 'abc123' },
    ]);
    // Server prompt carries the approved scope header and the issue context.
    expect(work.prompt).toContain('Ship the thing');
    expect(work.prompt).toContain('It works');
    expect(work.prompt).toContain(issue.key);
    expect(work.prompt).toContain('Export filtered results');

    // DB invariants: one running run, order running, issue in_progress,
    // legacy lease stamps untouched (managed ownership is the run row).
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
    expect(runs[0].attempt).toBe(1);
    expect(runs[0].ownerTokenId).toBe(owner.tokenId);
    expect(runs[0].agentId).toBe(agent.id);
    expect(runs[0].heartbeatAt).not.toBeNull();
    const [orderRow] = await testDb.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(orderRow.state).toBe('running');
    const [issueRow] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
    expect(issueRow.status).toBe('in_progress');
    expect(issueRow.claimedAt).toBeNull();
    expect(issueRow.heartbeatAt).toBeNull();
    expect(agent.lastSeenAt === null || agent.lastSeenAt instanceof Date).toBe(true);
    const [agentRow] = await testDb.select().from(agentRuns);
    expect(agentRow).toBeDefined();
    const acts = await testDb.select().from(activities).where(eq(activities.issueId, issue.id));
    expect(acts.some((a) => a.kind === 'status_changed')).toBe(true);
    const receipts = await testDb.select().from(workReceipts);
    const acquireReceipts = receipts.filter((r) => r.operation === 'acquire_work');
    expect(acquireReceipts).toHaveLength(1);
    expect(acquireReceipts[0].resultRef).toBe(`agent_run:${work.runId}`);
    expect(acquireReceipts[0].digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('two eligible agents race for one order: exactly one winner', async () => {
    const repo = await seedRepo();
    const { project, order } = await approvedIssue({ title: 'Contended', repoId: repo.id });
    const a = await seedAgent({ projectIds: [project.id], repoIds: [repo.id], tokenName: 'a-tok' });
    const b = await seedAgent({ projectIds: [project.id], repoIds: [repo.id], tokenName: 'b-tok' });
    const queue = createWorkQueueService(testDb, { now });

    const settled = await Promise.all([
      queue.acquire(a.owner, { agentId: a.agent.id, requestId: randomUUID() }),
      queue.acquire(b.owner, { agentId: b.agent.id, requestId: randomUUID() }),
    ]);
    const winners = settled.filter((s) => s.work !== null);
    expect(winners).toHaveLength(1);
    expect(settled.filter((s) => s.work === null)[0].retryAfterMs).toBe(30_000);
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
  });

  it('capacity one: concurrent named and next claims compete, exactly one winner', async () => {
    const project = await seedProject('managed', 'MG');
    const first = await approvedIssue({ title: 'First', project });
    advance(1_000);
    const second = await approvedIssue({ title: 'Second', project });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], capacity: 1 });
    const queue = createWorkQueueService(testDb, { now });

    // The loser legitimately fails instead of returning empty: a named
    // acquire at capacity throws CAPACITY, an unnamed one returns
    // `{ work: null, retryAfterMs }`. Promise.all would surface the
    // named loss as a rejection; allSettled pins the real invariant —
    // exactly one winner, exactly one persisted run — either way.
    const settled = await Promise.allSettled([
      queue.acquire(owner, { agentId: agent.id, issueKey: second.issue.key, requestId: randomUUID() }),
      queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() }),
    ]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const withWork = fulfilled.filter((s) => s.value.work !== null);
    expect(withWork).toHaveLength(1);
    const losers = settled.filter((s) => !(s.status === 'fulfilled' && s.value.work !== null));
    expect(losers).toHaveLength(1);
    const loser = losers[0]!;
    if (loser.status === 'rejected') {
      expect(loser.reason).toBeInstanceOf(ApiError);
      expect((loser.reason as ApiError).code).toBe('CAPACITY');
    } else {
      expect(loser.value.work).toBeNull();
      expect(loser.value.retryAfterMs).toBe(30_000);
    }
    const runs = await testDb.select().from(agentRuns);
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
  });

  it('ranks urgent first, then earliest approvedAt, then order id', async () => {
    const project = await seedProject('managed', 'RK');
    const low = await approvedIssue({ title: 'Low early', project, priority: 'low' });
    advance(1_000);
    const urgent = await approvedIssue({ title: 'Urgent late', project, priority: 'urgent' });
    advance(1_000);
    const high = await approvedIssue({ title: 'High later', project, priority: 'high' });
    const { agent, owner } = await seedAgent({
      projectIds: [project.id],
      capacity: 3,
    });
    const queue = createWorkQueueService(testDb, { now });

    const first = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(first.work!.issueKey).toBe(urgent.issue.key);
    const second = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(second.work!.issueKey).toBe(high.issue.key);
    const third = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(third.work!.issueKey).toBe(low.issue.key);

    // Same priority: earliest approvedAt wins (fresh approval batch).
    const p2 = await seedProject('managed', 'TI');
    const early = await approvedIssue({ title: 'Early', project: p2 });
    advance(5_000);
    const late = await approvedIssue({ title: 'Late', project: p2 });
    const agent2 = await seedAgent({ projectIds: [p2.id] });
    const q2 = createWorkQueueService(testDb, { now });
    const tie = await q2.acquire(agent2.owner, { agentId: agent2.agent.id, requestId: randomUUID() });
    expect(tie.work!.issueKey).toBe(early.issue.key);
    expect(tie.work!.orderId).toBeLessThan(late.order.id);
  });

  it('paused projects admit no new work; named paused start conflicts, approval still queues', async () => {
    const { project, issue, order } = await approvedIssue({ title: 'Paused work', mode: 'paused' });
    expect(order.state).toBe('queued');
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });

    const acq = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acq.work).toBeNull();
    expect(acq.retryAfterMs).toBe(30_000);
    await expectApiError(
      queue.acquire(owner, { agentId: agent.id, issueKey: issue.key, requestId: randomUUID() }),
      409,
    );
    expect(await testDb.select().from(agentRuns)).toEqual([]);
    const [orderRow] = await testDb.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(orderRow.state).toBe('queued');
  });

  it('named ineligible starts conflict; unknown issue/project keys are 404', async () => {
    const project = await seedProject('managed', 'NM');
    const issuesSvc = createIssuesService(testDb, { now });
    const unapproved = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'No order' });
    await issuesSvc.updateIssue(unapproved.id, { status: 'todo', assigneeKind: 'agent' });
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });

    await expectApiError(
      queue.acquire(owner, { agentId: agent.id, issueKey: unapproved.key, requestId: randomUUID() }),
      409,
    );
    await expectApiError(
      queue.acquire(owner, { agentId: agent.id, issueKey: 'NM-9999', requestId: randomUUID() }),
      404,
    );
    await expectApiError(
      queue.acquire(owner, { agentId: agent.id, projectKey: 'ZZ', requestId: randomUUID() }),
      404,
    );
    expect(await testDb.select().from(agentRuns)).toEqual([]);
  });

  it('unavailable agents are refused: disabled, revoked token, token mismatch, unknown agent', async () => {
    const { project } = await approvedIssue({ title: 'Guarded' });
    const queue = createWorkQueueService(testDb, { now });

    const disabled = await seedAgent({ projectIds: [project.id], enabled: false });
    await expectApiError(
      queue.acquire(disabled.owner, { agentId: disabled.agent.id, requestId: randomUUID() }),
      403,
    );

    const revoked = await seedAgent({ projectIds: [project.id] });
    await testDb
      .update(apiTokens)
      .set({ revokedAt: new Date(nowMs) })
      .where(eq(apiTokens.id, revoked.token.id));
    await expectApiError(
      queue.acquire(revoked.owner, { agentId: revoked.agent.id, requestId: randomUUID() }),
      403,
    );

    const good = await seedAgent({ projectIds: [project.id] });
    // Owner token does not match the agent registration: fencing refusal.
    await expectApiError(
      queue.acquire(revoked.owner, { agentId: good.agent.id, requestId: randomUUID() }),
      403,
    );
    await expectApiError(
      queue.acquire(good.owner, { agentId: 999999, requestId: randomUUID() }),
      404,
    );
    expect(await testDb.select().from(agentRuns)).toEqual([]);
  });

  it('allowlist, repository scope and capabilities filter before ranking (ineligible urgent does not starve eligible high)', async () => {
    const repo = await seedRepo();
    const project = await seedProject('managed', 'AL');
    const urgent = await approvedIssue({
      title: 'Urgent needs gpu',
      project,
      priority: 'urgent',
      repoId: repo.id,
      snapshot: implementSnapshot(repo.id, { requiredCapabilities: ['gpu'] }),
    });
    advance(1_000);
    const high = await approvedIssue({ title: 'High plain', project, priority: 'high', repoId: repo.id });

    // Agent lacks the gpu capability and repo scope... give repo but not capability.
    const lacking = await seedAgent({ projectIds: [project.id], repoIds: [repo.id] });
    const queue = createWorkQueueService(testDb, { now });
    const acq = await queue.acquire(lacking.owner, { agentId: lacking.agent.id, requestId: randomUUID() });
    expect(acq.work!.issueKey).toBe(high.issue.key);
    // Urgent order untouched.
    const [urgentRow] = await testDb.select().from(workOrders).where(eq(workOrders.id, urgent.order.id));
    expect(urgentRow.state).toBe('queued');

    // Agent outside the project allowlist sees an empty queue.
    const outsider = await seedAgent({ projectIds: [], repoIds: [repo.id] });
    const empty = await queue.acquire(outsider.owner, {
      agentId: outsider.agent.id,
      requestId: randomUUID(),
    });
    expect(empty.work).toBeNull();

    // Capable agent with repo scope can take the urgent item.
    const capable = await seedAgent({
      projectIds: [project.id],
      repoIds: [repo.id],
      capabilities: ['gpu'],
    });
    const taken = await queue.acquire(capable.owner, {
      agentId: capable.agent.id,
      requestId: randomUUID(),
    });
    expect(taken.work!.issueKey).toBe(urgent.issue.key);

    // Repo scope: agent allowed the project but not the snapshot repository.
    const p2 = await seedProject('managed', 'RS');
    const needsRepo = await approvedIssue({ title: 'Needs repo', project: p2, repoId: repo.id });
    const noRepo = await seedAgent({ projectIds: [p2.id], repoIds: [] });
    const missed = await queue.acquire(noRepo.owner, { agentId: noRepo.agent.id, requestId: randomUUID() });
    expect(missed.work).toBeNull();
    const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, needsRepo.order.id));
    expect(row.state).toBe('queued');
  });

  it('replays an acquisition by request id without a second attempt; mismatched body conflicts; stale replay refused', async () => {
    const { project, order } = await approvedIssue({ title: 'Replay me' });
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });
    const requestId = randomUUID();

    const first = await queue.acquire(owner, { agentId: agent.id, requestId });
    const replay = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(replay.work!.runId).toBe(first.work!.runId);
    expect(replay.work!.attempt).toBe(1);
    expect(await testDb.select().from(agentRuns)).toHaveLength(1);
    const allReceipts = await testDb.select().from(workReceipts);
    expect(allReceipts.filter((r) => r.operation === 'acquire_work')).toHaveLength(1);

    // Same UUID, different input: conflict, no new effects.
    const other = await approvedIssue({ title: 'Other work', project });
    await expectApiError(
      queue.acquire(owner, { agentId: agent.id, issueKey: other.issue.key, requestId }),
      409,
    );

    // End the run; replaying the historical acquisition must not resurrect it.
    const runsSvc = createRunsService(testDb, { now });
    await runsSvc.release(
      owner,
      { runId: first.work!.runId, requestId: randomUUID() },
      'voluntary',
      false,
    );
    const err = await expectApiError(queue.acquire(owner, { agentId: agent.id, requestId }), 409);
    expect(err.message).toContain('STALE_RUN');
    expect(await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id))).toHaveLength(1);
  });

  it('acquisition replay re-runs the full gate: paused, de-scoped and disabled agents receive no prompt', async () => {
    const { project, order } = await approvedIssue({ title: 'Gate replay' });
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });
    const requestId = randomUUID();

    const first = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(first.work).not.toBeNull();
    const replayOk = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(replayOk.work!.runId).toBe(first.work!.runId);

    // Paused mid-flight blocks replay (admission gate re-run), lease untouched.
    await testDb.update(projects).set({ executionMode: 'paused' }).where(eq(projects.id, project.id));
    const pausedErr = await expectApiError(queue.acquire(owner, { agentId: agent.id, requestId }), 409);
    expect(pausedErr.message).toContain('STALE_RUN');
    await testDb.update(projects).set({ executionMode: 'managed' }).where(eq(projects.id, project.id));
    expect((await queue.acquire(owner, { agentId: agent.id, requestId })).work!.runId).toBe(first.work!.runId);

    // De-scoped (project allowlist emptied) mid-flight blocks replay.
    await testDb.update(agents).set({ allowedProjectIds: [] }).where(eq(agents.id, agent.id));
    const descopeErr = await expectApiError(queue.acquire(owner, { agentId: agent.id, requestId }), 409);
    expect(descopeErr.message).toContain('STALE_RUN');
    await testDb.update(agents).set({ allowedProjectIds: [project.id] }).where(eq(agents.id, agent.id));
    expect((await queue.acquire(owner, { agentId: agent.id, requestId })).work!.runId).toBe(first.work!.runId);

    // Disabled mid-flight blocks replay.
    await testDb.update(agents).set({ enabled: false }).where(eq(agents.id, agent.id));
    await expectApiError(queue.acquire(owner, { agentId: agent.id, requestId }), 403);
    await testDb.update(agents).set({ enabled: true }).where(eq(agents.id, agent.id));
    expect((await queue.acquire(owner, { agentId: agent.id, requestId })).work!.runId).toBe(first.work!.runId);

    // The lease itself was never disturbed by the refused replays.
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
  });

  it('acquisition replay respects capability and repository scope removal', async () => {
    const repo = await seedRepo();
    const { project } = await approvedIssue({
      title: 'Scoped replay',
      repoId: repo.id,
      snapshot: implementSnapshot(repo.id, { requiredCapabilities: ['gpu'] }),
    });
    const { agent, owner } = await seedAgent({
      projectIds: [project.id],
      repoIds: [repo.id],
      capabilities: ['gpu'],
    });
    const queue = createWorkQueueService(testDb, { now });
    const requestId = randomUUID();

    const first = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(first.work).not.toBeNull();
    expect((await queue.acquire(owner, { agentId: agent.id, requestId })).work!.runId).toBe(
      first.work!.runId,
    );

    // Capability removed mid-flight: replay is gated out.
    await testDb.update(agents).set({ capabilityLabels: [] }).where(eq(agents.id, agent.id));
    const capErr = await expectApiError(queue.acquire(owner, { agentId: agent.id, requestId }), 409);
    expect(capErr.message).toContain('STALE_RUN');
    await testDb.update(agents).set({ capabilityLabels: ['gpu'] }).where(eq(agents.id, agent.id));
    expect((await queue.acquire(owner, { agentId: agent.id, requestId })).work!.runId).toBe(
      first.work!.runId,
    );

    // Repository scope removed mid-flight: replay is gated out.
    await testDb.update(agents).set({ allowedRepositoryIds: [] }).where(eq(agents.id, agent.id));
    const repoErr = await expectApiError(queue.acquire(owner, { agentId: agent.id, requestId }), 409);
    expect(repoErr.message).toContain('STALE_RUN');
    const runs = await testDb.select().from(agentRuns);
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
  });

  it('empty polls create no receipt; the same request id may later find real work', async () => {
    const project = await seedProject('managed', 'EP');
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });
    const requestId = randomUUID();

    const empty = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(empty.work).toBeNull();
    expect(await testDb.select().from(workReceipts)).toEqual([]);

    await approvedIssue({ title: 'Arrived later', project });
    const later = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(later.work).not.toBeNull();
    expect(await testDb.select().from(agentRuns)).toHaveLength(1);
  });

  it('capacity is counted across projects under the agent lock', async () => {
    const p1 = await seedProject('managed', 'C1');
    const p2 = await seedProject('managed', 'C2');
    await approvedIssue({ title: 'In one', project: p1 });
    await approvedIssue({ title: 'In two', project: p2 });
    const { agent, owner } = await seedAgent({ projectIds: [p1.id, p2.id], capacity: 1 });
    const queue = createWorkQueueService(testDb, { now });

    const first = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(first.work).not.toBeNull();
    const second = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(second.work).toBeNull();
    expect(await testDb.select().from(agentRuns)).toHaveLength(1);
  });

  it('dependency readiness: next and named claims skip a blocked dependent, and a cancelled predecessor never unblocks it (5A)', async () => {
    const project = await seedProject('managed', 'DP');
    const issuesSvc = createIssuesService(testDb, { now });
    const approver = await seedUser(`approver-dp-${randomUUID()}@example.com`);
    const pred = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Predecessor' });
    const dep = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Dependent' });
    const free = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Free' });
    // Link before approval: applying the edge bumps the dependent scope.
    await createIssueLinksService(testDb, { now }).createLink(
      pred.id,
      `user:${approver.id}`,
      randomUUID(),
      { otherIssueId: dep.id, relation: 'blocks' },
    );
    const approveAtCurrentScope = async (issueId: number) => {
      const [row] = await testDb
        .select()
        .from(issuesTable)
        .where(eq(issuesTable.id, issueId));
      return createWorkOrdersService(testDb, { now }).approve(
        issueId,
        row!.scopeVersion,
        researchSnapshot(),
        `user:${approver.id}`,
        randomUUID(),
      );
    };
    const predOrder = await approveAtCurrentScope(pred.id);
    advance(1_000);
    await approveAtCurrentScope(dep.id);
    advance(1_000);
    await approveAtCurrentScope(free.id);
    const { agent, owner } = await seedAgent({ projectIds: [project.id], capacity: 2 });
    const queue = createWorkQueueService(testDb, { now });

    // Named start on the dependent names the unmet predecessor.
    const named = await expectApiError(
      queue.acquire(owner, { agentId: agent.id, issueKey: dep.key, requestId: randomUUID() }),
      409,
    );
    expect(named.message).toContain(pred.key);
    // Next-claim selects the predecessor first, then the free issue —
    // never the dependent while its predecessor is not done.
    const first = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(first.work!.issueKey).toBe(pred.key);
    const second = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(second.work!.issueKey).toBe(free.key);
    const third = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(third.work).toBeNull();

    // Cancelling the predecessor replaces its live attempt with a
    // non-done terminal state: the dependent stays blocked.
    const runsSvc = createRunsService(testDb, { now });
    await runsSvc.release(
      owner,
      { runId: first.work!.runId, requestId: randomUUID() },
      'crash',
      false,
    );
    await createWorkOrdersService(testDb, { now }).cancel(
      predOrder.id,
      `user:${approver.id}`,
      randomUUID(),
    );
    const [predRow] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, pred.id));
    expect(predRow!.status).toBe('cancelled');
    const stillBlocked = await expectApiError(
      queue.acquire(owner, { agentId: agent.id, issueKey: dep.key, requestId: randomUUID() }),
      409,
    );
    expect(stillBlocked.message).toContain(pred.key);
  });

  it('reaps expired runs on acquisition, frees capacity, and honors retry cooldown across fresh service instances', async () => {
    const project = await seedProject('managed', 'RC');
    const first = await approvedIssue({ title: 'Will expire', project });
    advance(1_000);
    const second = await approvedIssue({ title: 'Next up', project });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], capacity: 1 });

    const queue1 = createWorkQueueService(testDb, { now });
    const acquired = await queue1.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(acquired.work!.issueKey).toBe(first.issue.key);

    // Process restart before cooldown: a fresh factory, clock past expiry.
    advance(16 * 60_000);
    const queue2 = createWorkQueueService(testDb, { now });
    const next = await queue2.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(next.work!.issueKey).toBe(second.issue.key);

    // First run was reaped exactly once as expired; order waits for cooldown.
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, first.order.id));
    expect(runs[0].state).toBe('expired');
    const [firstOrder] = await testDb.select().from(workOrders).where(eq(workOrders.id, first.order.id));
    expect(firstOrder.state).toBe('retry_wait');
    expect(firstOrder.consecutiveFailures).toBe(1);
    expect(firstOrder.retryAt).toEqual(new Date(nowMs + 60_000));
    const [firstIssue] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, first.issue.id));
    expect(firstIssue.status).toBe('todo');

    // Before cooldown the expired order is not eligible again (slot busy too).
    const runsSvc = createRunsService(testDb, { now });
    await runsSvc.release(
      owner,
      { runId: next.work!.runId, requestId: randomUUID() },
      'crash',
      true,
    );
    const tooEarly = await createWorkQueueService(testDb, { now }).acquire(owner, {
      agentId: agent.id,
      requestId: randomUUID(),
    });
    expect(tooEarly.work).toBeNull();

    // At the cooldown instant the retry is due and gets the next attempt ordinal.
    advance(60_000);
    const retried = await createWorkQueueService(testDb, { now }).acquire(owner, {
      agentId: agent.id,
      requestId: randomUUID(),
    });
    expect(retried.work!.issueKey).toBe(first.issue.key);
    expect(retried.work!.attempt).toBe(2);
  });

  it('carries project slug, factory role, and skill index from the live order snapshot', async () => {
    const repo = await seedRepo();
    const project = await seedProject('managed', 'IS');
    const pack = await createSkillPacksService(testDb).register({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    await createFactoryProfilesService(testDb).upsert(project.id, {
      skillPackId: pack.id,
      skillPinSha: pack.pinSha,
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      roleSkillIds: {
        implementer: ['pre-pr-gate', 'own-pr-shepherd'],
        reviewer: ['team-pr-review'],
        qa: [],
      },
      cycleCap: 5,
    });
    const { issue } = await approvedIssue({
      title: 'Factory payload',
      repoId: repo.id,
      project,
    });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], repoIds: [repo.id] });
    await createAgentsService(testDb).updateAgent(agent.id, { factoryRole: 'implementer' });
    await createFactoryProfilesService(testDb).upsert(project.id, {
      skillPackId: pack.id,
      skillPinSha: 'c'.repeat(40),
      alwaysOnRulePath: 'skills/changed-after-approval.md',
      roleSkillIds: {
        implementer: ['changed-after-approval'],
        reviewer: ['team-pr-review'],
        qa: [],
      },
      updatePackPin: true,
    });

    const acquired = await createWorkQueueService(testDb, { now }).acquire(owner, {
      agentId: agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });

    expect(acquired.work?.projectSlug).toBe(project.slug);
    expect(acquired.work?.skillIndex?.skillIds).toContain('pre-pr-gate');
    expect(acquired.work?.factoryRole).toBe('implementer');
    expect(acquired.work?.skillIndex).toEqual({
      role: 'implementer',
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      skillIds: ['pre-pr-gate', 'own-pr-shepherd'],
      pinSha: 'b'.repeat(40),
    });
  });

  it('does not let a reviewer or QA factory role acquire implement work', async () => {
    const repo = await seedRepo();
    const { project, issue } = await approvedIssue({
      title: 'Implement only',
      repoId: repo.id,
      keyPrefix: 'FR',
    });
    const reviewer = await seedAgent({
      projectIds: [project.id],
      repoIds: [repo.id],
      tokenName: 'reviewer-token',
    });
    await createAgentsService(testDb).updateAgent(reviewer.agent.id, { factoryRole: 'reviewer' });
    const reviewerClaim = await createWorkQueueService(testDb, { now }).acquire(reviewer.owner, {
      agentId: reviewer.agent.id,
      requestId: randomUUID(),
    });
    expect(reviewerClaim.work).toBeNull();

    const qa = await seedAgent({
      projectIds: [project.id],
      repoIds: [repo.id],
      tokenName: 'qa-token',
    });
    await createAgentsService(testDb).updateAgent(qa.agent.id, { factoryRole: 'qa' });
    const qaClaim = await createWorkQueueService(testDb, { now }).acquire(qa.owner, {
      agentId: qa.agent.id,
      requestId: randomUUID(),
    });
    expect(qaClaim.work).toBeNull();

    const implementer = await seedAgent({
      projectIds: [project.id],
      repoIds: [repo.id],
      tokenName: 'implementer-token',
    });
    await createAgentsService(testDb).updateAgent(implementer.agent.id, {
      factoryRole: 'implementer',
    });
    const implementerClaim = await createWorkQueueService(testDb, { now }).acquire(
      implementer.owner,
      { agentId: implementer.agent.id, issueKey: issue.key, requestId: randomUUID() },
    );
    expect(implementerClaim.work?.issueKey).toBe(issue.key);
  });

  it('hands out urgent work, then replacements of delivered orders, then first attempts by priority', async () => {
    const project = await seedProject('managed', 'FF');
    const low = await approvedIssue({ title: 'Fresh low', project, priority: 'low' });
    advance(1000);
    const high = await approvedIssue({ title: 'Fresh high', project, priority: 'high' });
    advance(1000);
    const urgent = await approvedIssue({ title: 'Urgent fresh', project, priority: 'urgent' });
    advance(1000);
    const delivered = await approvedIssue({ title: 'Delivered', project, priority: 'medium' });
    const { agent, owner } = await seedAgent({ projectIds: [project.id] });
    const queue = createWorkQueueService(testDb, { now });
    const first = await queue.acquire(owner, {
      agentId: agent.id,
      issueKey: delivered.issue.key,
      requestId: randomUUID(),
    });
    await createDeliveriesService(testDb, { now }).submit(
      owner,
      { runId: first.work!.runId, requestId: randomUUID() },
      {
        summary: 'Done',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'checked' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'Report body' }],
      },
    );
    advance(1000);
    const user = await seedUser('reviser@example.com');
    await createWorkOrdersService(testDb, { now }).revise(delivered.order.id, `user:${user.id}`, randomUUID(), {
      feedbackMd: 'Changes requested',
      expectedScopeVersion: 1,
    });

    const overview = await createWorkOverviewService(testDb, { now }).getOverview();
    const expected = [urgent.issue.key, delivered.issue.key, high.issue.key, low.issue.key];
    expect(overview.sections.ready.items.map((item) => item.issueKey)).toEqual(expected);

    const claimed: (string | undefined)[] = [];
    for (let i = 0; i < expected.length; i += 1) {
      const next = await seedAgent({ projectIds: [project.id] });
      const acq = await queue.acquire(next.owner, { agentId: next.agent.id, requestId: randomUUID() });
      claimed.push(acq.work?.issueKey);
    }
    expect(claimed).toEqual(expected);
  });
});
