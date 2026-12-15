import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import {
  activities,
  agentRuns,
  agents,
  apiTokens,
  comments,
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
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import {
  MAX_RESULT_REF_LENGTH,
  withReceipt,
} from '../../src/server/services/workReceipts.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;

async function seedUser(email = 'owner@example.com') {
  const [user] = await testDb
    .insert(users)
    .values({ email, passwordHash: 'hash' })
    .returning();
  return user;
}

async function seedToken(name = 'runner-token') {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name, tokenHash: `hash-${name}-${randomUUID()}` })
    .returning();
  return token;
}

async function seedProject(mode: 'legacy' | 'managed' | 'paused', keyPrefix = 'IS', onPrMerged: 'none' | 'review' | 'done' = 'review') {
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
  return project;
}

async function seedRepo(slug = 'repo') {
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'Repo', slug })
    .returning();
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

async function orderRows(issueId?: number) {
  return issueId === undefined
    ? testDb.select().from(workOrders)
    : testDb.select().from(workOrders).where(eq(workOrders.issueId, issueId));
}

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

describe.skipIf(!url)('work orders: approval, receipts and executionMode guards (2B)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
  });

  it('creates no work order from assignment-shaped legacy inputs on a managed project', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const issuesSvc = createIssuesService(testDb);
    const automationsSvc = createAutomationsService(testDb);
    const token = await seedToken();

    // REST create with assigneeKind agent.
    const restCreated = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'REST assigned',
      assigneeKind: 'agent',
      repositoryIds: [repo.id],
    });
    // MCP-shaped creation (token actor, same service the MCP tool calls).
    const mcpCreated = await issuesSvc.createIssue(
      { projectId: project.id, title: 'MCP assigned', assigneeKind: 'agent', repositoryIds: [repo.id] },
      { tokenId: token.id, tokenName: token.name },
    );
    // Palette-shaped patch: todo + agent assignment.
    const patched = await issuesSvc.updateIssue(restCreated.id, {
      status: 'todo',
      assigneeKind: 'agent',
    });
    expect(patched.status).toBe('todo');
    // Plain todo transition alone.
    const todoOnly = await issuesSvc.updateIssue(mcpCreated.id, { status: 'todo' });
    expect(todoOnly.status).toBe('todo');

    // Automation that assigns + moves to todo on issue creation.
    await automationsSvc.createAutomation({
      name: 'assign on create',
      trigger: { type: 'issue_created' },
      actions: [
        { type: 'set_assignee_kind', assigneeKind: 'agent' },
        { type: 'set_status', status: 'todo' },
      ],
    });
    await issuesSvc.createIssue({ projectId: project.id, title: 'Automation assigned' });

    expect(await orderRows()).toEqual([]);
    expect(await testDb.select().from(workReceipts)).toEqual([]);
  });

  it('approves managed work atomically: queued order, todo+agent issue, honest timeline fact', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Managed task',
      repositoryIds: [repo.id],
    });

    const ordersSvc = createWorkOrdersService(testDb);
    const order = await ordersSvc.approve(
      created.id,
      1,
      implementSnapshot(repo.id),
      `user:${user.id}`,
      randomUUID(),
    );
    expect(order.state).toBe('queued');
    expect(order.kind).toBe('implement');
    expect(order.scopeVersion).toBe(1);
    expect(order.snapshot.objective).toBe('Ship the thing');
    expect(order.consecutiveFailures).toBe(0);

    const [issue] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
    expect(issue.status).toBe('todo');
    expect(issue.assigneeKind).toBe('agent');
    expect(issue.claimedAt).toBeNull();
    expect(issue.heartbeatAt).toBeNull();

    // Timeline fact with preserved actor metadata; never agent_completed.
    const acts = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, created.id));
    const approval = acts.find(
      (a) => a.kind === 'status_changed' && (a.payload as { workOrderId?: number }).workOrderId === order.id,
    );
    expect(approval).toBeDefined();
    expect(approval!.actorKind).toBe('user');
    expect(acts.some((a) => a.kind === 'agent_completed')).toBe(false);
  });

  // Fix E I8: approval must refuse scopes no submission could ever
  // satisfy (submission caps: 32 checks / 16 artifacts) — validation
  // error, zero orders created. Exactly at the caps approves.
  it('I8: approval rejects >32 criteria / >16 roles with zero orders; 32/16 approves', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Big scope' });
    const ordersSvc = createWorkOrdersService(testDb);
    const manyCriteria = Array.from({ length: 33 }, (_, i) => ({ id: `c${i + 1}`, text: `Criterion ${i + 1}` }));
    const manyRoles = Array.from({ length: 17 }, (_, i) => ({ role: `role-${i + 1}`, kind: 'report' as const }));

    const tooManyCriteria = await ordersSvc
      .approve(created.id, 1, researchSnapshot({ criteria: manyCriteria }), `user:${user.id}`, randomUUID())
      .catch((e) => e);
    expect(tooManyCriteria).toBeInstanceOf(ApiError);
    expect((tooManyCriteria as ApiError).status).toBe(400);
    expect(await orderRows(created.id)).toHaveLength(0);

    const tooManyRoles = await ordersSvc
      .approve(created.id, 1, researchSnapshot({ requiredArtifactRoles: manyRoles }), `user:${user.id}`, randomUUID())
      .catch((e) => e);
    expect(tooManyRoles).toBeInstanceOf(ApiError);
    expect((tooManyRoles as ApiError).status).toBe(400);
    expect(await orderRows(created.id)).toHaveLength(0);

    const atCaps = await ordersSvc.approve(
      created.id,
      1,
      researchSnapshot({
        criteria: manyCriteria.slice(0, 32),
        requiredArtifactRoles: manyRoles.slice(0, 16),
      }),
      `user:${user.id}`,
      randomUUID(),
    );
    expect(atCaps.state).toBe('queued');
    expect(atCaps.snapshot.criteria).toHaveLength(32);
    expect(atCaps.snapshot.requiredArtifactRoles).toHaveLength(16);
    expect(await orderRows(created.id)).toHaveLength(1);
  });

  it('parses the snapshot on write and never mutates it afterwards', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'T', repositoryIds: [repo.id] });
    const ordersSvc = createWorkOrdersService(testDb);
    const snapshot = implementSnapshot(repo.id);
    const order = await ordersSvc.approve(created.id, 1, snapshot, `user:${user.id}`, randomUUID());

    const stopped = await ordersSvc.stop(order.id, `user:${user.id}`, randomUUID());
    expect(stopped.snapshot).toEqual(order.snapshot);
    const retried = await ordersSvc.retry(order.id, `user:${user.id}`, randomUUID());
    expect(retried.snapshot).toEqual(order.snapshot);
    expect(retried.state).toBe('queued');
  });

  it('rejects stale-scope approval and approval on legacy projects', async () => {
    const managed = await seedProject('managed', 'MG');
    const repo = await seedRepo();
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: managed.id, title: 'T', repositoryIds: [repo.id] });
    const ordersSvc = createWorkOrdersService(testDb);

    await expectApiError(
      ordersSvc.approve(created.id, 99, implementSnapshot(repo.id), `user:${user.id}`, randomUUID()),
      409,
    );
    expect(await orderRows(created.id)).toEqual([]);

    // Scope edit bumps the version; the old expected version is now stale.
    await issuesSvc.updateIssue(created.id, { title: 'T edited' });
    await expectApiError(
      ordersSvc.approve(created.id, 1, implementSnapshot(repo.id), `user:${user.id}`, randomUUID()),
      409,
    );
    const order = await ordersSvc.approve(created.id, 2, implementSnapshot(repo.id), `user:${user.id}`, randomUUID());
    expect(order.scopeVersion).toBe(2);

    // Legacy project: approval is refused, issue untouched.
    const legacy = await seedProject('legacy', 'LG');
    const legacyIssue = await issuesSvc.createIssue({ projectId: legacy.id, title: 'Old way', repositoryIds: [repo.id] });
    await expectApiError(
      ordersSvc.approve(legacyIssue.id, 1, implementSnapshot(repo.id), `user:${user.id}`, randomUUID()),
      409,
    );
    expect(await orderRows(legacyIssue.id)).toEqual([]);
  });

  it('validates approval shape: implement needs repos, research may be repo-less, parents rejected', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);

    const impl = await issuesSvc.createIssue({ projectId: project.id, title: 'Impl', repositoryIds: [repo.id] });
    await expectApiError(
      ordersSvc.approve(impl.id, 1, implementSnapshot(repo.id, { allowedRepositoryIds: [], requiredArtifactRoles: [{ role: 'report', kind: 'report' }] }), `user:${user.id}`, randomUUID(), 'implement'),
      409,
    );
    await expectApiError(
      ordersSvc.approve(impl.id, 1, implementSnapshot(999999), `user:${user.id}`, randomUUID()),
      422,
    );
    await expectApiError(
      ordersSvc.approve(impl.id, 1, researchSnapshot({ criteria: [] }), `user:${user.id}`, randomUUID()),
      400,
    );

    const research = await issuesSvc.createIssue({ projectId: project.id, title: 'Research' });
    const order = await ordersSvc.approve(research.id, 1, researchSnapshot(), `user:${user.id}`, randomUUID());
    expect(order.kind).toBe('research');

    // Parent with children cannot be approved.
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent' });
    await issuesSvc.createIssue({ projectId: project.id, title: 'Child', parentId: parent.id });
    await expectApiError(
      ordersSvc.approve(parent.id, 1, researchSnapshot(), `user:${user.id}`, randomUUID()),
      409,
    );

    // Token owners cannot approve (human identity only).
    const token = await seedToken();
    const other = await issuesSvc.createIssue({ projectId: project.id, title: 'Other' });
    await expectApiError(
      ordersSvc.approve(other.id, 1, researchSnapshot(), `token:${token.id}`, randomUUID()),
      403,
    );
  });

  it('allows exactly one concurrent approval per issue', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Race' });
    const ordersSvc = createWorkOrdersService(testDb);
    const attempt = () =>
      ordersSvc.approve(created.id, 1, researchSnapshot(), `user:${user.id}`, randomUUID());
    const settled = await Promise.allSettled([attempt(), attempt()]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await orderRows(created.id)).toHaveLength(1);
  });

  it('replays approve from the receipt without duplicating effects; conflicting body conflicts', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Replay' });
    const ordersSvc = createWorkOrdersService(testDb);
    const ownerKey = `user:${user.id}`;
    const requestId = randomUUID();

    const first = await ordersSvc.approve(created.id, 1, researchSnapshot(), ownerKey, requestId);
    const replay = await ordersSvc.approve(created.id, 1, researchSnapshot(), ownerKey, requestId);
    expect(replay.id).toBe(first.id);
    expect(await orderRows(created.id)).toHaveLength(1);

    // Same owner + operation + UUID, different body: conflict, not replay.
    await expectApiError(
      ordersSvc.approve(created.id, 1, researchSnapshot({ objective: 'Different' }), ownerKey, requestId),
      409,
    );

    // Another owner cannot receive the first owner's recorded result.
    const user2 = await seedUser('second@example.com');
    await expectApiError(
      ordersSvc.approve(created.id, 1, researchSnapshot(), `user:${user2.id}`, requestId),
      409,
    );
    expect(await orderRows(created.id)).toHaveLength(1);
  });

  it('withReceipt: canonical digest, rollback on failure, bounded refs, owner isolation', async () => {
    const user = await seedUser();
    const ownerKey = `user:${user.id}`;
    const requestId = randomUUID();
    let executions = 0;

    const run = (input: unknown, req = requestId, owner = ownerKey) =>
      withReceipt(
        testDb,
        { ownerKey: owner, operation: 'test_op', requestId: req, input },
        async (tx) => {
          executions += 1;
          return { resultRef: `thing:${executions}`, value: executions };
        },
        async (_tx, resultRef) => Number(resultRef.split(':')[1]),
      );

    const first = await run({ b: 2, a: { d: 4, c: 3 } });
    // Same canonical input with different key order replays.
    const replay = await run({ a: { c: 3, d: 4 }, b: 2 });
    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.value).toBe(first.value);
    expect(executions).toBe(1);

    // Array order is preserved in the digest: reordered array conflicts.
    await expectApiError(run({ list: [2, 1] }), 409);

    // Failed operation rolls back the reservation: retry may succeed.
    const failReq = randomUUID();
    await expect(
      withReceipt(testDb, { ownerKey, operation: 'test_op', requestId: failReq, input: { x: 1 } }, async () => {
        throw new ApiError(409, 'boom');
      }),
    ).rejects.toThrow('boom');
    expect(
      await testDb.select().from(workReceipts).where(eq(workReceipts.requestId, failReq)),
    ).toEqual([]);
    const recovered = await withReceipt(
      testDb,
      { ownerKey, operation: 'test_op', requestId: failReq, input: { x: 1 } },
      async () => ({ resultRef: 'thing:9', value: 9 }),
      async (_tx, ref) => Number(ref.split(':')[1]),
    );
    expect(recovered.value).toBe(9);

    // Oversized / malformed result references are refused before storing.
    await expectApiError(
      withReceipt(
        testDb,
        { ownerKey, operation: 'test_op', requestId: randomUUID(), input: {} },
        async () => ({ resultRef: `thing:${'1'.repeat(MAX_RESULT_REF_LENGTH)}`, value: 1 }),
      ),
      400,
    );
    await expectApiError(
      withReceipt(
        testDb,
        { ownerKey, operation: 'test_op', requestId: randomUUID(), input: {} },
        async () => ({ resultRef: 'not a ref', value: 1 }),
      ),
      400,
    );

    // Different owner, same UUID + body: executes independently.
    const other = await run({ b: 2, a: { d: 4, c: 3 } }, requestId, `user:${user.id + 100}`);
    expect(other.replayed).toBe(false);
  });

  it('registerAgent validates refs, dedupes allowlists, one agent per token, capacity bounds', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const token = await seedToken();
    const svc = createAgentsService(testDb);

    const agent = await svc.registerAgent({
      tokenId: token.id,
      displayName: 'Runner One',
      kind: 'runner',
      capacity: 2,
      allowedProjectIds: [project.id, project.id],
      allowedRepositoryIds: [repo.id, repo.id],
      capabilityLabels: ['node', 'node'],
    });
    expect(agent.allowedProjectIds).toEqual([project.id]);
    expect(agent.allowedRepositoryIds).toEqual([repo.id]);
    expect(agent.enabled).toBe(true);

    const token2 = await seedToken('second');
    await expectApiError(
      svc.registerAgent({ tokenId: token2.id, displayName: 'X', kind: 'runner', allowedProjectIds: [999999] }),
      422,
    );
    await expectApiError(
      svc.registerAgent({ tokenId: token2.id, displayName: 'X', kind: 'runner', allowedRepositoryIds: [999999] }),
      422,
    );
    await expectApiError(
      svc.registerAgent({ tokenId: 999999, displayName: 'X', kind: 'runner' }),
      422,
    );
    await expectApiError(
      svc.registerAgent({ tokenId: token.id, displayName: 'Dup', kind: 'interactive' }),
      409,
    );
    await expectApiError(
      svc.registerAgent({ tokenId: token2.id, displayName: 'X', kind: 'runner', capacity: 0 }),
      400,
    );
    await expectApiError(
      svc.registerAgent({ tokenId: token2.id, displayName: 'X', kind: 'runner', capacity: 17 }),
      400,
    );

    // Empty allowlist is stored but allows nothing (acquisition checks in 2C).
    const empty = await svc.registerAgent({ tokenId: token2.id, displayName: 'Empty', kind: 'interactive' });
    expect(empty.allowedProjectIds).toEqual([]);
    expect(empty.allowedRepositoryIds).toEqual([]);
  });

  it('denies legacy claim/heartbeat/complete/ask on managed issues and protects live-order fields', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Guarded', repositoryIds: [repo.id] });
    await ordersSvc.approve(created.id, 1, implementSnapshot(repo.id), `user:${user.id}`, randomUUID());

    await expectApiError(issuesSvc.claimIssue(created.key), 409);
    await expectApiError(issuesSvc.heartbeatIssue(created.key), 409);
    await expectApiError(issuesSvc.completeIssue(created.key, { summary: 'done by legacy' }), 409);
    await expectApiError(issuesSvc.askQuestion(created.key, { questionMd: 'Which?' }), 409);
    expect(await testDb.select().from(comments).where(eq(comments.issueId, created.id))).toEqual([]);

    // Protected edits are rejected while a live order exists (409, actionable).
    for (const patch of [
      { status: 'in_progress' as const },
      { status: 'done' as const },
      { assigneeKind: 'user' as const },
      { title: 'Renamed mid-work' },
      { descriptionMd: 'Changed scope' },
      { acceptanceCriteriaMd: 'Changed criteria' },
    ]) {
      await expectApiError(issuesSvc.updateIssue(created.id, patch), 409);
    }
    await expectApiError(issuesSvc.setIssueRepositories(created.id, []), 409);

    // Priority and labels remain editable.
    const patched = await issuesSvc.updateIssue(created.id, { priority: 'high', labels: ['x'] });
    expect(patched.priority).toBe('high');
    expect(patched.labels).toEqual(['x']);

    // Ordinary comments remain allowed.
    await issuesSvc.addComment(created.id, { authorKind: 'user', bodyMd: 'Note' });
  });

  it('Fix A: a completion-marked comment cannot land on managed work (addComment rechecks mode under the project lock)', async () => {
    // completeIssue checks the mode in its own short transaction and
    // writes the completion through addComment afterwards; the guard
    // inside addComment's project-locked transaction is what stops a
    // mode flip in that gap from recording a legacy completion
    // (`agent_completed`) on managed work.
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'No legacy completion' });

    await expectApiError(
      issuesSvc.addComment(created.id, { authorKind: 'agent', bodyMd: 'done by legacy', completion: true }),
      409,
    );
    expect(await testDb.select().from(comments).where(eq(comments.issueId, created.id))).toEqual([]);
    expect(
      await testDb
        .select()
        .from(activities)
        .where(and(eq(activities.issueId, created.id), eq(activities.kind, 'agent_completed'))),
    ).toEqual([]);
  });

  it('denies managed completion-like updates without an order; scope edits bump scopeVersion only on real change', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'No order yet' });

    await expectApiError(issuesSvc.completeIssue(created.key, { summary: 'legacy complete' }), 409);
    await expectApiError(issuesSvc.claimIssue(created.key), 409);
    await expectApiError(issuesSvc.updateIssue(created.id, { status: 'done' }), 409);
    await expectApiError(issuesSvc.updateIssue(created.id, { status: 'review' }), 409);

    // Plain todo transition is allowed but creates no order.
    const todo = await issuesSvc.updateIssue(created.id, { status: 'todo' });
    expect(todo.status).toBe('todo');
    expect(await orderRows(created.id)).toEqual([]);

    // Scope edits bump scopeVersion transactionally, only on actual change.
    const readVersion = async () => {
      const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
      return row.scopeVersion;
    };
    expect(await readVersion()).toBe(1);
    await issuesSvc.updateIssue(created.id, { title: 'No order yet' }); // same value: no bump
    expect(await readVersion()).toBe(1);
    await issuesSvc.updateIssue(created.id, { descriptionMd: 'New scope text' });
    expect(await readVersion()).toBe(2);
    await issuesSvc.updateIssue(created.id, { priority: 'low' }); // not scope: no bump
    expect(await readVersion()).toBe(2);
  });

  it('leaves legacy behavior untouched: scopeVersion fixed, claim stamps a lease, agent_claimed semantics', async () => {
    const project = await seedProject('legacy');
    const issuesSvc = createIssuesService(testDb);
    const automationsSvc = createAutomationsService(testDb);
    await automationsSvc.createAutomation({
      name: 'on claim',
      trigger: { type: 'agent_claimed' },
      actions: [{ type: 'set_priority', priority: 'urgent' }],
    });
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Legacy task' });
    await issuesSvc.updateIssue(created.id, { title: 'Legacy renamed' });
    const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
    expect(row.scopeVersion).toBe(1);
    expect(row.contextVersion).toBe(1);

    const claimed = await issuesSvc.claimIssue(created.key);
    expect(claimed.status).toBe('in_progress');
    expect(claimed.assigneeKind).toBe('agent');
    expect(claimed.claimedAt).not.toBeNull();
    const after = await issuesSvc.getIssueByKey(created.key);
    expect(after.priority).toBe('urgent'); // agent_claimed automation fired as before
  });

  it('stop/held, retry and cancel transitions respect order state and clear lease stamps', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const user = await seedUser();
    const token = await seedToken();
    const agentSvc = createAgentsService(testDb);
    const agent = await agentSvc.registerAgent({
      tokenId: token.id,
      displayName: 'Runner',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
    });
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Lifecycle', repositoryIds: [repo.id] });
    const ownerKey = `user:${user.id}`;
    const order = await ordersSvc.approve(created.id, 1, implementSnapshot(repo.id), ownerKey, randomUUID());

    // Seed a live run + failure history directly (acquisition is 2C).
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: created.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Runner',
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning();
    await testDb.update(workOrders).set({ consecutiveFailures: 2 }).where(eq(workOrders.id, order.id));

    const stopped = await ordersSvc.stop(order.id, ownerKey, randomUUID());
    expect(stopped.state).toBe('held');
    expect(stopped.holdReason).toBeTruthy();
    const [runAfterStop] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, run.id));
    expect(runAfterStop.state).toBe('cancelled');
    expect(runAfterStop.finishedAt).not.toBeNull();
    let [issue] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
    expect(issue.status).toBe('blocked');
    expect(issue.claimedAt).toBeNull();

    const retried = await ordersSvc.retry(order.id, ownerKey, randomUUID());
    expect(retried.state).toBe('queued');
    expect(retried.consecutiveFailures).toBe(0);
    expect(retried.retryAt).toBeNull();
    [issue] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
    expect(issue.status).toBe('todo');
    expect(issue.assigneeKind).toBe('agent');

    // Cancel: terminal, clears stamps, frees the live-order slot.
    const cancelReq = randomUUID();
    const cancelled = await ordersSvc.cancel(order.id, ownerKey, cancelReq);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.endedAt).not.toBeNull();
    [issue] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
    expect(issue.status).toBe('cancelled');
    expect(issue.claimedAt).toBeNull();
    expect(issue.heartbeatAt).toBeNull();

    // Replay of the same cancel request succeeds after the terminal transition.
    const replay = await ordersSvc.cancel(order.id, ownerKey, cancelReq);
    expect(replay.id).toBe(order.id);
    expect(replay.state).toBe('cancelled');

    // New request on ended work conflicts; retry of cancelled conflicts.
    await expectApiError(ordersSvc.cancel(order.id, ownerKey, randomUUID()), 409);
    await expectApiError(ordersSvc.retry(order.id, ownerKey, randomUUID()), 409);

    // Slot freed: a fresh approval on a reopened backlog issue succeeds.
    await testDb.update(issuesTable).set({ status: 'backlog', assigneeKind: 'unassigned' }).where(eq(issuesTable.id, created.id));
    const fresh = await ordersSvc.approve(created.id, 1, implementSnapshot(repo.id), ownerKey, randomUUID());
    expect(fresh.state).toBe('queued');
  });

  it('refuses retry/stop of submitted work and stop retires an open question', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const ownerKey = `user:${user.id}`;

    const submittedIssue = await issuesSvc.createIssue({ projectId: project.id, title: 'Submitted' });
    const submitted = await ordersSvc.approve(submittedIssue.id, 1, researchSnapshot(), ownerKey, randomUUID());
    await testDb
      .update(workOrders)
      .set({ state: 'submitted', submittedAt: new Date() })
      .where(eq(workOrders.id, submitted.id));
    await testDb.update(issuesTable).set({ status: 'review' }).where(eq(issuesTable.id, submittedIssue.id));
    await expectApiError(ordersSvc.retry(submitted.id, ownerKey, randomUUID()), 409);
    await expectApiError(ordersSvc.stop(submitted.id, ownerKey, randomUUID()), 409);

    // Waiting-answer order with an open question: human stop retires it.
    const waitingIssue = await issuesSvc.createIssue({ projectId: project.id, title: 'Waiting' });
    const waiting = await ordersSvc.approve(waitingIssue.id, 1, researchSnapshot(), ownerKey, randomUUID());
    await testDb.update(workOrders).set({ state: 'waiting_answer' }).where(eq(workOrders.id, waiting.id));
    await testDb.update(issuesTable).set({ status: 'blocked' }).where(eq(issuesTable.id, waitingIssue.id));
    const [question] = await testDb
      .insert(issueQuestions)
      .values({ issueId: waitingIssue.id, authorKind: 'agent', questionMd: 'Which?' })
      .returning();
    await expectApiError(ordersSvc.retry(waiting.id, ownerKey, randomUUID()), 409);
    const stopped = await ordersSvc.stop(waiting.id, ownerKey, randomUUID());
    expect(stopped.state).toBe('held');
    const [after] = await testDb.select().from(issueQuestions).where(eq(issueQuestions.id, question.id));
    expect(after.status).toBe('withdrawn');
    // After retiring the question, retry is available again.
    const retried = await ordersSvc.retry(waiting.id, ownerKey, randomUUID());
    expect(retried.state).toBe('queued');
  });

  it('supersede ends the run, withdraws the question, returns to backlog for edit + reapprove', async () => {
    const project = await seedProject('managed');
    const repo = await seedRepo();
    const user = await seedUser();
    const token = await seedToken();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token.id,
      displayName: 'Runner',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
    });
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const ownerKey = `user:${user.id}`;
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'To supersede', repositoryIds: [repo.id] });
    const order = await ordersSvc.approve(created.id, 1, implementSnapshot(repo.id), ownerKey, randomUUID());
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: created.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Runner',
      })
      .returning();
    const [question] = await testDb
      .insert(issueQuestions)
      .values({ issueId: created.id, authorKind: 'agent', questionMd: 'Blocked?', runId: run.id })
      .returning();

    const superseded = await ordersSvc.supersede(order.id, ownerKey, randomUUID());
    expect(superseded.state).toBe('superseded');
    expect(superseded.endedAt).not.toBeNull();
    const [runAfter] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, run.id));
    expect(runAfter.state).toBe('cancelled');
    const [qAfter] = await testDb.select().from(issueQuestions).where(eq(issueQuestions.id, question.id));
    expect(qAfter.status).toBe('withdrawn');
    const [issue] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id));
    expect(issue.status).toBe('backlog');

    // Edit (scope bump) then reapprove at the new version; superseded frees the slot.
    await issuesSvc.updateIssue(created.id, { descriptionMd: 'Revised scope' });
    const fresh = await ordersSvc.approve(created.id, 2, implementSnapshot(repo.id), ownerKey, randomUUID());
    expect(fresh.state).toBe('queued');
    expect(fresh.scopeVersion).toBe(2);
  });

  it('forbids deleting issues/parents with live orders; ended work cascades with its issue', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const ownerKey = `user:${user.id}`;

    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Guarded delete' });
    const order = await ordersSvc.approve(created.id, 1, researchSnapshot(), ownerKey, randomUUID());
    await expectApiError(issuesSvc.deleteIssue(created.id), 409);

    // Parent whose sub-issue has a live order cannot be deleted either.
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Parent' });
    const child = await issuesSvc.createIssue({ projectId: project.id, title: 'Child', parentId: parent.id });
    await ordersSvc.approve(
      child.id,
      1,
      researchSnapshot({
        modelPolicy: {
          mode: 'exact',
          profileId: 'profile-A',
          provider: 'openai',
          model: 'gpt-5.2-2026-01-01',
        },
      }),
      ownerKey,
      randomUUID(),
    );
    await expectApiError(issuesSvc.deleteIssue(parent.id), 409);

    // After cancellation (ended), deletion cascades order/run/question rows.
    await ordersSvc.cancel(order.id, ownerKey, randomUUID());
    await issuesSvc.deleteIssue(created.id);
    expect(await testDb.select().from(issuesTable).where(eq(issuesTable.id, created.id))).toEqual([]);
    expect(await testDb.select().from(workOrders).where(eq(workOrders.issueId, created.id))).toEqual([]);
  });

  it('restricts token/agent deletion when runs reference them', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const token = await seedToken();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token.id,
      displayName: 'Runner',
      kind: 'runner',
      allowedProjectIds: [project.id],
    });
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Has run' });
    const order = await ordersSvc.approve(created.id, 1, researchSnapshot(), `user:${user.id}`, randomUUID());
    await testDb.insert(agentRuns).values({
      orderId: order.id,
      issueId: created.id,
      agentId: agent.id,
      ownerTokenId: token.id,
      attempt: 1,
      state: 'failed',
      agentDisplayName: 'Runner',
      finishedAt: new Date(),
    });

    await expect(testDb.delete(agents).where(eq(agents.id, agent.id))).rejects.toThrow();
    await expect(testDb.delete(apiTokens).where(eq(apiTokens.id, token.id))).rejects.toThrow();
  });

  it('records managed PR merges as observations only (no status transition, no parent rollup)', async () => {
    const managed = await seedProject('managed', 'MG', 'done');
    const legacy = await seedProject('legacy', 'LG', 'done');
    const repo = await seedRepo();
    const issuesSvc = createIssuesService(testDb);
    const prSvc = createPullRequestsService(testDb);

    const managedIssue = await issuesSvc.createIssue({ projectId: managed.id, title: 'Managed PR', repositoryIds: [repo.id] });
    const pr = await prSvc.linkPullRequest(managedIssue.key, {
      repositoryId: repo.id,
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'merged',
    });
    await prSvc.applyPullRequestMerged(pr.id, [managedIssue.key]);
    await prSvc.applyPullRequestMerged(pr.id, [managedIssue.key]); // redelivery: still one observation
    let [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, managedIssue.id));
    expect(row.status).toBe('backlog');
    const mergedActs = await testDb
      .select()
      .from(activities)
      .where(and(eq(activities.issueId, managedIssue.id), eq(activities.kind, 'pr_merged')));
    expect(mergedActs).toHaveLength(1);

    // Legacy counterpart still applies onPrMerged=done.
    const legacyIssue = await issuesSvc.createIssue({ projectId: legacy.id, title: 'Legacy PR', repositoryIds: [repo.id] });
    const legacyPr = await prSvc.linkPullRequest(legacyIssue.key, {
      repositoryId: repo.id,
      number: 8,
      url: 'https://github.com/o/r/pull/8',
      state: 'merged',
    });
    await prSvc.applyPullRequestMerged(legacyPr.id, [legacyIssue.key]);
    [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, legacyIssue.id));
    expect(row.status).toBe('done');
  });

  it('disables automatic parent completion for managed projects', async () => {
    const project = await seedProject('managed');
    const issuesSvc = createIssuesService(testDb);
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Container' });
    const childA = await issuesSvc.createIssue({ projectId: project.id, title: 'A', parentId: parent.id });
    const childB = await issuesSvc.createIssue({ projectId: project.id, title: 'B', parentId: parent.id });
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, childA.id));
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, childB.id));
    // A service write under the same parent triggers the rollup check.
    await issuesSvc.updateIssue(childB.id, { priority: 'high' });
    const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, parent.id));
    expect(row.status).not.toBe('done');
  });

  it('treats paused as managed-family: approval queues, legacy tools denied', async () => {
    const project = await seedProject('paused');
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Paused' });
    const order = await ordersSvc.approve(created.id, 1, researchSnapshot(), `user:${user.id}`, randomUUID());
    expect(order.state).toBe('queued');
    await expectApiError(issuesSvc.claimIssue(created.key), 409);
  });

  it('(5C-f) stopping a waiting_answer order ends its waiting_answer run as cancelled and withdraws the question', async () => {
    const project = await seedProject('managed');
    const user = await seedUser();
    const token = await seedToken();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token.id,
      displayName: 'Runner',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [],
    });
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const ownerKey = `user:${user.id}`;
    const created = await issuesSvc.createIssue({ projectId: project.id, title: 'Waiting answer run' });
    const order = await ordersSvc.approve(created.id, 1, researchSnapshot(), ownerKey, randomUUID());
    const askedAt = new Date('2026-01-01T00:05:00.000Z');
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: created.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'waiting_answer',
        finishedAt: askedAt,
        handoffMd: 'Blocked on the answer',
        agentDisplayName: 'Runner',
      })
      .returning();
    await testDb.update(workOrders).set({ state: 'waiting_answer' }).where(eq(workOrders.id, order.id));
    await testDb.update(issuesTable).set({ status: 'blocked' }).where(eq(issuesTable.id, created.id));
    const [question] = await testDb
      .insert(issueQuestions)
      .values({ issueId: created.id, authorKind: 'agent', questionMd: 'Which?', runId: run.id })
      .returning();

    const stopped = await ordersSvc.stop(order.id, ownerKey, randomUUID());
    expect(stopped.state).toBe('held');
    const [runAfter] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, run.id));
    expect(runAfter.state).toBe('cancelled');
    // The run finished at the ask; ending the work must not rewrite
    // that instant, and the open question is withdrawn unchanged.
    expect(runAfter.finishedAt?.getTime()).toBe(askedAt.getTime());
    const [qAfter] = await testDb.select().from(issueQuestions).where(eq(issueQuestions.id, question.id));
    expect(qAfter.status).toBe('withdrawn');
  });
});
