import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createDb } from '../../src/server/db/client.js';
import * as schemaDb from '../../src/server/db/schema.js';
import {
  agents,
  agentRuns,
  apiTokens,
  issueQuestions,
  issues,
  projects,
  repositories,
  workOrders,
  workReceipts,
} from '../../src/server/db/schema.js';
import {
  createIssueRequestSchema,
  createProjectRequestSchema,
  mcpUpdateIssueInputSchema,
  updateIssueRequestSchema,
  updateProjectRequestSchema,
  workOrderSnapshotSchema,
  type WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;

function validSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: 'Because it matters',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...overrides,
  };
}

async function seedIssue() {
  const [project] = await testDb
    .insert(projects)
    .values({ name: 'Infra', slug: 'infra', keyPrefix: 'IS' })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'Repo', slug: 'repo' })
    .returning();
  const [issue] = await testDb
    .insert(issues)
    .values({ projectId: project.id, key: 'IS-1', title: 'Task' })
    .returning();
  return { project, repo, issue };
}

async function seedToken(name = 'runner-token') {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name, tokenHash: `hash-${name}-${randomUUID()}` })
    .returning();
  return token;
}

async function seedAgent(tokenId: number, overrides: Partial<typeof agents.$inferInsert> = {}) {
  const [agent] = await testDb
    .insert(agents)
    .values({
      tokenId,
      displayName: 'Runner One',
      kind: 'runner',
      runnerLabel: 'runner-one',
      ...overrides,
    })
    .returning();
  return agent;
}

async function seedOrder(
  issueId: number,
  overrides: Partial<typeof workOrders.$inferInsert> = {},
) {
  const [order] = await testDb
    .insert(workOrders)
    .values({
      issueId,
      kind: 'implement',
      scopeVersion: 1,
      snapshot: validSnapshot(),
      ...overrides,
    })
    .returning();
  return order;
}

describe.skipIf(!url)('managed work schema', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
  });

  it('defaults project executionMode to managed and issue versions to 1', async () => {
    const { project, issue } = await seedIssue();
    expect(project.executionMode).toBe('managed');
    expect(issue.scopeVersion).toBe(1);
    expect(issue.contextVersion).toBe(1);
  });

  it('allows exactly one running attempt for an issue across different connections', async () => {
    const { issue } = await seedIssue();
    const token = await seedToken();
    const agent = await seedAgent(token.id);
    const order = await seedOrder(issue.id);

    const a = createDb(url!);
    const b = createDb(url!);
    const clientA = await a.pool.connect();
    const clientB = await b.pool.connect();
    try {
      const pidA = (
        await clientA.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0].pid;
      const pidB = (
        await clientB.query<{ pid: number }>('select pg_backend_pid() as pid')
      ).rows[0].pid;
      expect(pidA).not.toBe(pidB);

      const dbA = drizzle(clientA, { schema: schemaDb });
      const dbB = drizzle(clientB, { schema: schemaDb });
      const base = {
        orderId: order.id,
        issueId: issue.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        state: 'running' as const,
        agentDisplayName: 'Runner One',
        expiresAt: new Date(Date.now() + 60_000),
      };
      const settled = await Promise.allSettled([
        dbA.insert(agentRuns).values({ ...base, attempt: 1 }),
        dbB.insert(agentRuns).values({ ...base, attempt: 2 }),
      ]);
      expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);

      const running = await testDb
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.state, 'running'));
      expect(running).toHaveLength(1);
    } finally {
      clientA.release();
      clientB.release();
      await a.pool.end();
      await b.pool.end();
    }
  });

  it('keeps multiple terminal attempts legal but attempt numbers unique per order', async () => {
    const { issue } = await seedIssue();
    const token = await seedToken();
    const agent = await seedAgent(token.id);
    const order = await seedOrder(issue.id);
    const finished = {
      orderId: order.id,
      issueId: issue.id,
      agentId: agent.id,
      ownerTokenId: token.id,
      agentDisplayName: 'Runner One',
      finishedAt: new Date(),
    };
    await testDb
      .insert(agentRuns)
      .values([
        { ...finished, attempt: 1, state: 'succeeded' },
        { ...finished, attempt: 2, state: 'failed', failureCode: 'crash' },
        { ...finished, attempt: 3, state: 'expired', failureCode: 'lease_expired' },
      ]);
    await expect(
      testDb
        .insert(agentRuns)
        .values({ ...finished, attempt: 2, state: 'cancelled' }),
    ).rejects.toThrow();
  });

  it('allows at most one live order per issue and frees the slot at ended states', async () => {
    const { issue } = await seedIssue();
    const first = await seedOrder(issue.id, { state: 'queued' });
    await expect(seedOrder(issue.id, { state: 'retry_wait' })).rejects.toThrow();

    await testDb
      .update(workOrders)
      .set({ state: 'accepted', acceptedAt: new Date(), endedAt: new Date() })
      .where(eq(workOrders.id, first.id));
    const second = await seedOrder(issue.id, { state: 'queued' });
    expect(second.issueId).toBe(issue.id);
    expect(second.consecutiveFailures).toBe(0);
    expect(second.state).toBe('queued');
  });

  it('rejects a run whose issue does not match its order', async () => {
    const { issue } = await seedIssue();
    const [other] = await testDb
      .insert(issues)
      .values({ projectId: issue.projectId, key: 'IS-2', title: 'Other' })
      .returning();
    const token = await seedToken();
    const agent = await seedAgent(token.id);
    const order = await seedOrder(issue.id);
    await expect(
      testDb.insert(agentRuns).values({
        orderId: order.id,
        issueId: other.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Runner One',
      }),
    ).rejects.toThrow();
  });

  it('enforces unique agent token, capacity bounds, and empty allowlists', async () => {
    const { project, repo } = await seedIssue();
    const token = await seedToken();
    const agent = await seedAgent(token.id);
    expect(agent.allowedProjectIds).toEqual([]);
    expect(agent.allowedRepositoryIds).toEqual([]);
    expect(agent.enabled).toBe(true);
    expect(agent.capacity).toBe(1);
    expect(agent.lastSeenAt).toBeNull();

    const token2 = await seedToken('second');
    await expect(
      testDb.insert(agents).values({
        tokenId: token.id,
        displayName: 'Dup',
        kind: 'interactive',
      }),
    ).rejects.toThrow();
    await expect(
      testDb.insert(agents).values({
        tokenId: token2.id,
        displayName: 'Bad capacity',
        kind: 'runner',
        capacity: 0,
      }),
    ).rejects.toThrow();
    await expect(
      testDb.insert(agents).values({
        tokenId: token2.id,
        displayName: 'Bad capacity high',
        kind: 'runner',
        capacity: 17,
      }),
    ).rejects.toThrow();

    const scoped = await seedAgent(token2.id, {
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: ['node'],
    });
    expect(scoped.allowedProjectIds).toEqual([project.id]);
  });

  it('enforces receipt replay uniqueness and owner-key format', async () => {
    const token = await seedToken();
    const requestId = randomUUID();
    const row = {
      ownerKey: `token:${token.id}`,
      operation: 'start_work',
      requestId,
      digest: 'a'.repeat(64),
      resultRef: 'run:1',
    };
    await testDb.insert(workReceipts).values(row);
    await expect(testDb.insert(workReceipts).values(row)).rejects.toThrow();
    // Same UUID under a different operation or owner is a distinct replay key.
    await testDb.insert(workReceipts).values({ ...row, operation: 'heartbeat_run' });
    await testDb.insert(workReceipts).values({ ...row, ownerKey: 'user:7' });
    await expect(
      testDb.insert(workReceipts).values({ ...row, ownerKey: 'bogus', requestId: randomUUID() }),
    ).rejects.toThrow();
  });

  it('accepts the briefed indexes by name', async () => {
    const rows = await testDb.execute<{ indexname: string }>(
      sql`select indexname from pg_indexes where schemaname = 'public'`,
    );
    const names = new Set(rows.rows.map((r) => r.indexname));
    for (const name of [
      'work_orders_live_issue_unique',
      'work_orders_state_retry_issue_idx',
      'agent_runs_running_issue_unique',
      'agent_runs_order_attempt_unique',
      'agent_runs_state_expires_idx',
      'work_receipts_owner_operation_request_unique',
    ]) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it('ties issue questions to runs optionally', async () => {
    const { issue } = await seedIssue();
    const token = await seedToken();
    const agent = await seedAgent(token.id);
    const order = await seedOrder(issue.id);
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: issue.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'waiting_answer',
        agentDisplayName: 'Runner One',
        finishedAt: new Date(),
      })
      .returning();
    const [legacy] = await testDb
      .insert(issueQuestions)
      .values({ issueId: issue.id, authorKind: 'agent', questionMd: 'Legacy?' })
      .returning();
    expect(legacy.runId).toBeNull();
    const [managed] = await testDb
      .insert(issueQuestions)
      .values({
        issueId: issue.id,
        authorKind: 'agent',
        questionMd: 'Managed?',
        runId: run.id,
        status: 'answered' as const,
        answerMd: 'Yes',
        answeredByKind: 'user' as const,
        answeredAt: new Date(),
      })
      .returning();
    expect(managed.runId).toBe(run.id);
  });

  it('validates snapshots: duplicate criteria/roles and out-of-scope repos are rejected', () => {
    const parsed = workOrderSnapshotSchema.parse({
      objective: 'O',
      description: 'D',
      criteria: [{ id: 'c1', text: 'one' }],
      allowedRepositoryIds: [11],
      requiredCapabilities: ['node'],
      requiredArtifactRoles: [{ role: 'pr', kind: 'pr', repositoryId: 11 }],
      requiresHumanReview: true,
      initialBaseCommits: [{ repositoryId: 11, commitSha: 'abc123' }],
    });
    expect(parsed.maxAttempts).toBe(3);

    expect(
      workOrderSnapshotSchema.safeParse(
        validSnapshot({
          criteria: [
            { id: 'dup', text: 'one' },
            { id: 'dup', text: 'two' },
          ],
        }),
      ).success,
    ).toBe(false);
    expect(
      workOrderSnapshotSchema.safeParse(
        validSnapshot({
          requiredArtifactRoles: [
            { role: 'report', kind: 'report' },
            { role: 'report', kind: 'test' },
          ],
        }),
      ).success,
    ).toBe(false);
    expect(
      workOrderSnapshotSchema.safeParse(
        validSnapshot({
          allowedRepositoryIds: [11],
          requiredArtifactRoles: [{ role: 'pr', kind: 'pr', repositoryId: 99 }],
        }),
      ).success,
    ).toBe(false);
    expect(
      workOrderSnapshotSchema.safeParse(
        validSnapshot({
          allowedRepositoryIds: [11],
          initialBaseCommits: [{ repositoryId: 99, commitSha: 'abc123' }],
        }),
      ).success,
    ).toBe(false);
  });

  // Fix E I8: a snapshot approval permits must stay submittable — the
  // submission path accepts at most 32 checks / 16 artifacts, so the
  // snapshot schema enforces the same bounds (shared constants).
  it('snapshot bounds match submission limits: 32 criteria / 16 roles pass, 33 / 17 fail', () => {
    const criteria = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, text: `Criterion ${i + 1}` }));
    const roles = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ role: `role-${i + 1}`, kind: 'report' as const }));
    expect(workOrderSnapshotSchema.safeParse(validSnapshot({ criteria: criteria(32) })).success).toBe(true);
    expect(workOrderSnapshotSchema.safeParse(validSnapshot({ criteria: criteria(33) })).success).toBe(false);
    expect(
      workOrderSnapshotSchema.safeParse(validSnapshot({ requiredArtifactRoles: roles(16) })).success,
    ).toBe(true);
    expect(
      workOrderSnapshotSchema.safeParse(validSnapshot({ requiredArtifactRoles: roles(17) })).success,
    ).toBe(false);
  });

  it('does not accept mode, version, or owner fields on existing requests', () => {
    const project = updateProjectRequestSchema.parse({
      name: 'Renamed',
      executionMode: 'managed',
    } as never);
    expect(project).not.toHaveProperty('executionMode');

    const created = createProjectRequestSchema.parse({
      name: 'P',
      slug: 'p',
      keyPrefix: 'AB',
      executionMode: 'managed',
    } as never);
    expect(created).not.toHaveProperty('executionMode');

    const issue = updateIssueRequestSchema.parse({
      title: 'Renamed',
      scopeVersion: 9,
      contextVersion: 9,
      ownerTokenId: 3,
      executionMode: 'managed',
    } as never);
    expect(issue).not.toHaveProperty('scopeVersion');
    expect(issue).not.toHaveProperty('contextVersion');
    expect(issue).not.toHaveProperty('ownerTokenId');

    const createdIssue = createIssueRequestSchema.parse({
      projectId: 1,
      title: 'T',
      scopeVersion: 9,
      ownerTokenId: 3,
    } as never);
    expect(createdIssue).not.toHaveProperty('scopeVersion');
    expect(createdIssue).not.toHaveProperty('ownerTokenId');

    const mcp = mcpUpdateIssueInputSchema.parse({
      issue_key: 'IS-1',
      title: 'Renamed',
      scope_version: 9,
      owner_token_id: 3,
    } as never);
    expect(mcp).not.toHaveProperty('scope_version');
    expect(mcp).not.toHaveProperty('owner_token_id');
  });
});
