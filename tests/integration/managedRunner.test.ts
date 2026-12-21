import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  apiTokens,
  deliveries,
  deliveryArtifacts,
  issues as issuesTable,
  projects,
  pullRequests,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { createManagedRunner } from '../../runner/src/managedRunner.js';
import type { RunnerConfig } from '../../runner/src/config.js';
import type { AgentSpawner, SpawnOutcome, SpawnRequest } from '../../runner/src/spawner.js';
import {
  HttpMcpClient,
  TaskboardToolError,
} from '../../runner/src/taskboardClient.js';
import type { RunnerLogger } from '../../runner/src/runner.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

const url = process.env.TEST_DATABASE_URL;

type App = ReturnType<typeof createApp>;
let app: App;

const silentLogger: RunnerLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Bridges the runner's HTTP MCP client onto the in-process Hono app. */
const bridgedFetch = (async (input: unknown, init?: RequestInit) => {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request)?.url ?? '';
  return app.request(new URL(raw).pathname, init);
}) as typeof fetch;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Fake agent child: writes one valid submission outcome document for its
 * run (derived from `TASKBOARD_RESULT_PATH`) and exits cleanly — exactly
 * the 3C outcome-file contract, with no supervisor fakes in between.
 */
class FakeChildSpawner implements AgentSpawner {
  readonly requests: SpawnRequest[] = [];
  submissionFor: ((runId: number, repoId: number) => unknown) | null = null;

  async spawn(request: SpawnRequest): Promise<SpawnOutcome> {
    this.requests.push(request);
    const runId = request.runId ?? -1;
    const resultPath = request.env.TASKBOARD_RESULT_PATH;
    if (!resultPath) throw new Error('fake child: no TASKBOARD_RESULT_PATH');
    const build = this.submissionFor;
    const doc = build
      ? build(runId, 0)
      : {
          run_id: runId,
          type: 'submission',
          submission: {
            summary: 'Managed parity delivery',
            checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'parity evidence' }],
            artifacts: [{ role: 'report', kind: 'report', value: 'Parity report' }],
          },
        };
    writeFileSync(resultPath, JSON.stringify(doc));
    return { exitCode: 0, timedOut: false, signal: null, stdoutTail: '', stderrTail: '' };
  }
}

async function seedRunnerIdentity(opts: {
  projectId: number;
  repoIds?: number[];
  label: string;
  kind?: 'runner' | 'interactive';
}) {
  const raw = `tb_parity-${opts.label}-token`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `parity-${opts.label}`, tokenHash: hashToken(raw) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: `Parity Agent ${opts.label}`,
    kind: opts.kind ?? 'runner',
    capacity: 1,
    allowedProjectIds: [opts.projectId],
    allowedRepositoryIds: opts.repoIds ?? [],
    capabilityLabels: [],
  });
  return { raw, token, agent };
}

function implementSnapshot(repoId: number): WorkOrderSnapshot {
  return {
    objective: 'Ship the parity fix',
    description: '',
    criteria: [{ id: 'C1', text: 'Parity criterion' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [
      { role: 'analysis', kind: 'report' },
      { role: 'patch', kind: 'pr', repositoryId: repoId },
    ],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
}

const RESEARCH_SNAPSHOT: WorkOrderSnapshot = {
  objective: 'Research parity',
  description: '',
  criteria: [{ id: 'C1', text: 'Report written' }],
  allowedRepositoryIds: [],
  requiredCapabilities: [],
  requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
  requiresHumanReview: true,
  maxAttempts: 3,
  initialBaseCommits: [],
};

function runnerConfig(agentId: number, rawToken: string): RunnerConfig {
  return {
    baseUrl: 'http://taskboard.test',
    apiToken: rawToken,
    agentCommand: 'fake-child {prompt}',
    pollIntervalMs: 1_000,
    maxConcurrent: 1,
    runTimeoutMs: 60_000,
    repositories: [],
    maxRetries: 3,
    retryBackoffMs: 0,
    retryMaxBackoffMs: 0,
    killGraceMs: 5,
    managedAgentId: agentId,
    managedHeartbeatIntervalMs: 180_000,
    managedRequestTimeoutMs: 30_000,
  };
}

describe.skipIf(!url)('managed runner parity over real /mcp transport (4A)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('parity happy path with a real repository-scoped order', async () => {
    const root = makeTempDir('tb-parity-happy-');
    // Seed project+repo first so the snapshot can name the repo id.
    const [project] = await testDb
      .insert(projects)
      .values({
        name: 'Parity Project',
        slug: 'parity',
        keyPrefix: 'IS',
        executionMode: 'managed',
      })
      .returning();
    const [repo] = await testDb
      .insert(repositories)
      .values({
        name: 'App',
        slug: 'app',
        githubFullName: 'owner/repo',
        defaultBranch: 'main',
      })
      .returning();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Parity task',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [issueRow0] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    const order = await createWorkOrdersService(testDb).approve(
      issue.id,
      issueRow0.scopeVersion,
      implementSnapshot(repo.id),
      `user:${user.id}`,
      randomUUID(),
    );
    const identity = await seedRunnerIdentity({
      projectId: project.id,
      repoIds: [repo.id],
      label: 'happy2',
    });

    const spawner = new FakeChildSpawner();
    spawner.submissionFor = (runId) => ({
      run_id: runId,
      type: 'submission',
      submission: {
        summary: 'Managed parity delivery',
        checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'parity evidence' }],
        artifacts: [
          { role: 'analysis', kind: 'report', value: 'Parity report' },
          {
            role: 'patch',
            kind: 'pr',
            value: 'https://github.com/owner/repo/pull/7',
            repository_id: repo.id,
            head_sha: 'a'.repeat(40),
          },
        ],
      },
    });

    const client = new HttpMcpClient({
      baseUrl: 'http://taskboard.test',
      token: identity.raw,
      fetchFn: bridgedFetch,
    });

    const workspaceRoot = join(root, 'workspaces');
    const outcomeRoot = join(root, 'outcomes');
    const runner = createManagedRunner({
      client,
      spawner,
      config: runnerConfig(identity.agent.id, identity.raw),
      logger: silentLogger,
      outcomeRoot,
      prepareWorkspace: async (work) => {
        const cwd = join(workspaceRoot, `run-${work.runId}`);
        mkdirSync(cwd, { recursive: true });
        const pathsByRepositoryId: Record<number, string> = {};
        const revisions: Record<number, string> = {};
        for (const r of work.repositories) {
          pathsByRepositoryId[r.id] = cwd;
          revisions[r.id] = 'b'.repeat(40);
        }
        return {
          cwd,
          dir: workspaceRoot,
          pathsByRepositoryId,
          revisions,
          persistent: false,
          notes: [],
          cleanup: async () => ({ removedPaths: [cwd], retainedPaths: [] }),
        };
      },
    });

    const summary = await runner.pollOnce();
    expect(summary.claimed).toBe(1);
    expect(summary.spawned).toBe(1);
    expect(summary.submitted).toBe(1);
    expect(summary.released).toBe(0);
    expect(spawner.requests).toHaveLength(1);
    expect(spawner.requests[0]!.env.TASKBOARD_RESULT_PATH).toBeTruthy();
    expect(spawner.requests[0]!.prompt).toContain('TASKBOARD_RESULT_PATH');

    const deliveryRows = await testDb.select().from(deliveries);
    expect(deliveryRows).toHaveLength(1);
    expect(deliveryRows[0]).toMatchObject({
      orderId: order.id,
      scopeVersion: 1,
      summary: 'Managed parity delivery',
    });
    const arts = await testDb
      .select()
      .from(deliveryArtifacts)
      .orderBy(asc(deliveryArtifacts.id));
    expect(arts).toHaveLength(2);
    const prArt = arts.find((a) => a.role === 'patch')!;
    expect(prArt).toMatchObject({
      kind: 'pr',
      repositoryId: repo.id,
      headSha: 'a'.repeat(40),
    });
    expect(prArt.pullRequestId).not.toBeNull();
    const prs = await testDb.select().from(pullRequests);
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ id: prArt.pullRequestId, repositoryId: repo.id, number: 7 });

    const [run] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, deliveryRows[0]!.runId));
    expect(run.state).toBe('succeeded');
    const [ord] = await testDb.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(ord.state).toBe('submitted');
    const [iss] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
    expect(iss.status).toBe('review');
  });

  it('lost submit acknowledgement replays the same request_id over the wire to one delivery', async () => {
    const root = makeTempDir('tb-parity-lostack-');
    const [project] = await testDb
      .insert(projects)
      .values({
        name: 'Parity Project',
        slug: 'parity',
        keyPrefix: 'IS',
        executionMode: 'managed',
      })
      .returning();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Lost ack task',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [issueRow0] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    await createWorkOrdersService(testDb).approve(
      issue.id,
      issueRow0.scopeVersion,
      RESEARCH_SNAPSHOT,
      `user:${user.id}`,
      randomUUID(),
    );
    const identity = await seedRunnerIdentity({ projectId: project.id, label: 'lostack' });

    const spawner = new FakeChildSpawner();
    spawner.submissionFor = (runId) => ({
      run_id: runId,
      type: 'submission',
      submission: {
        summary: 'Lost ack delivery',
        checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'evidence' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'Report' }],
      },
    });

    const submitRequestIds: string[] = [];
    let submitSeen = 0;
    const lossyFetch = (async (input: unknown, init?: RequestInit) => {
      const res = await bridgedFetch(input as string, init);
      try {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: { request_id?: string } };
        };
        if (body.params?.name === 'submit_work') {
          submitRequestIds.push(body.params.arguments?.request_id ?? '');
          submitSeen += 1;
          if (submitSeen === 1) {
            // The server recorded the delivery; the acknowledgement is
            // lost on the wire. The supervisor must replay the SAME
            // request_id instead of submitting twice.
            throw new Error('submit acknowledgement lost');
          }
        }
      } catch (err) {
        if (err instanceof SyntaxError) return res;
        throw err;
      }
      return res;
    }) as typeof fetch;

    const client = new HttpMcpClient({
      baseUrl: 'http://taskboard.test',
      token: identity.raw,
      fetchFn: lossyFetch,
    });

    const workspaceRoot = join(root, 'workspaces');
    const runner = createManagedRunner({
      client,
      spawner,
      config: runnerConfig(identity.agent.id, identity.raw),
      logger: silentLogger,
      outcomeRoot: join(root, 'outcomes'),
      prepareWorkspace: async (work) => {
        const cwd = join(workspaceRoot, `run-${work.runId}`);
        mkdirSync(cwd, { recursive: true });
        return {
          cwd,
          dir: workspaceRoot,
          pathsByRepositoryId: {},
          revisions: {},
          persistent: false,
          notes: [],
          cleanup: async () => ({ removedPaths: [cwd], retainedPaths: [] }),
        };
      },
    });

    const summary = await runner.pollOnce();
    expect(summary.submitted).toBe(1);
    expect(submitSeen).toBeGreaterThanOrEqual(2);
    expect(new Set(submitRequestIds).size).toBe(1);
    expect(submitRequestIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(await testDb.select().from(deliveries)).toHaveLength(1);
    expect(await testDb.select().from(deliveryArtifacts)).toHaveLength(1);
  });

  it('STALE_RUN classification and errorCode survive the real /mcp transport', async () => {
    const [project] = await testDb
      .insert(projects)
      .values({
        name: 'Parity Project',
        slug: 'parity',
        keyPrefix: 'IS',
        executionMode: 'managed',
      })
      .returning();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Stale task',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [issueRow0] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    const order = await createWorkOrdersService(testDb).approve(
      issue.id,
      issueRow0.scopeVersion,
      RESEARCH_SNAPSHOT,
      `user:${user.id}`,
      randomUUID(),
    );
    const identity = await seedRunnerIdentity({
      projectId: project.id,
      label: 'stale',
      kind: 'interactive',
    });

    const client = new HttpMcpClient({
      baseUrl: 'http://taskboard.test',
      token: identity.raw,
      fetchFn: bridgedFetch,
    });
    const acquisition = await client.claimNextIssue({
      agentId: identity.agent.id,
      requestId: randomUUID(),
    });
    expect(acquisition.work).not.toBeNull();
    const runId = acquisition.work!.runId;
    await testDb
      .update(agentRuns)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(agentRuns.id, runId));

    const err = await client
      .submitWork(runId, randomUUID(), {
        summary: 'Too late',
        checks: [{ criterionId: 'C1', result: 'pass', evidence: 'evidence' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'Report' }],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TaskboardToolError);
    expect((err as TaskboardToolError).errorCode).toBe('STALE_RUN');
    expect(await testDb.select().from(deliveries)).toHaveLength(0);
    const [run] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, runId));
    expect(run.state).toBe('expired');
    const [ord] = await testDb.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(ord.state).toBe('retry_wait');
  });
});
