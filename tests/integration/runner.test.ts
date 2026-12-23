import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens, issueQuestions, issues, workOrders } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { createManagedRunner } from '../../runner/src/managedRunner.js';
import { HttpMcpClient } from '../../runner/src/taskboardClient.js';
import { NodeAgentSpawner, type AgentSpawner, type SpawnOutcome, type SpawnRequest } from '../../runner/src/spawner.js';
import type { RunnerConfig } from '../../runner/src/config.js';
import type { RunnerLogger } from '../../runner/src/runner.js';

const RAW_TOKEN = 'tb_runner-integration-token';
const TOKEN_HASH = hashToken(RAW_TOKEN);

type App = ReturnType<typeof createApp>;
let app: App;

const silentLogger: RunnerLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const fetchFn = (async (input: unknown, init?: RequestInit) => {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request)?.url ?? '';
  return app.request(new URL(raw).pathname, init);
}) as typeof fetch;

class RecordingSpawner implements AgentSpawner {
  readonly calls: SpawnRequest[] = [];
  repoId = 0;
  handler: ((req: SpawnRequest) => SpawnOutcome) | null = null;

  async spawn(request: SpawnRequest): Promise<SpawnOutcome> {
    this.calls.push(request);
    if (this.handler) return this.handler(request);
    const resultPath = request.env.TASKBOARD_RESULT_PATH;
    if (resultPath && request.runId !== undefined) {
      writeFileSync(
        resultPath,
        JSON.stringify({
          run_id: request.runId,
          type: 'submission',
          submission: {
            summary: 'Managed runner delivery',
            checks: [{ criterion_id: 'c1', result: 'pass', evidence: 'ok' }],
            artifacts: [
              {
                role: 'pr',
                kind: 'pr',
                value: 'https://github.com/acme/app/pull/1',
                repository_id: this.repoId,
                head_sha: 'a'.repeat(40),
              },
            ],
          },
        }),
      );
    }
    return {
      exitCode: 0,
      timedOut: false,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
    };
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function seedManagedWork(): Promise<{
  folder: string;
  key: string;
  agentId: number;
  repoId: number;
}> {
  const folder = makeTempDir('tb-runner-integration-');
  const project = await createProjectsService(testDb).createProject({
    name: 'Infra',
    slug: 'infra',
    keyPrefix: 'IS',
  });
  const repo = await createRepositoriesService(testDb).createRepository({
    name: 'App',
    slug: 'app',
    folderHint: folder,
  });
  await createProjectsService(testDb).updateProject(project.id, {
    defaultRepositoryIds: [repo.id],
  });
  const [token] = await testDb.select().from(apiTokens);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Runner',
    kind: 'runner',
    capacity: 1,
    allowedProjectIds: [project.id],
    allowedRepositoryIds: [repo.id],
  });
  const issue = await createIssuesService(testDb).createIssue({
    projectId: project.id,
    title: 'Fix login',
    descriptionMd: 'Users cannot log in',
    repositoryIds: [repo.id],
  });
  return { folder, key: issue.key, agentId: agent.id, repoId: repo.id };
}

function makeRunner(spawner: RecordingSpawner, agentId: number, folder: string, repoId: number) {
  const root = makeTempDir('tb-runner-ws-');
  const outcomeRoot = makeTempDir('tb-runner-out-');
  const config: RunnerConfig = {
    baseUrl: 'http://taskboard.test',
    apiToken: RAW_TOKEN,
    agentCommand: 'fake-agent {prompt}',
    pollIntervalMs: 1_000,
    maxConcurrent: 1,
    runTimeoutMs: 60_000,
    killGraceMs: 5,
    repositories: [{ id: repoId, path: folder, expectedRemote: 'https://github.com/acme/app.git' }],
    managedAgentId: agentId,
    managedWorkspaceRoot: root,
    managedHeartbeatIntervalMs: 180_000,
    managedRequestTimeoutMs: 30_000,
  };
  return createManagedRunner({
    client: new HttpMcpClient({ baseUrl: config.baseUrl, token: RAW_TOKEN, fetchFn }),
    spawner,
    config,
    logger: silentLogger,
    outcomeRoot,
    prepareWorkspace: async (work) => {
      const cwd = join(root, `run-${work.runId}`);
      mkdirSync(cwd, { recursive: true });
      const pathsByRepositoryId: Record<number, string> = {};
      const revisions: Record<number, string> = {};
      for (const repository of work.repositories) {
        pathsByRepositoryId[repository.id] = folder;
        revisions[repository.id] = 'b'.repeat(40);
      }
      return {
        cwd: folder,
        dir: root,
        pathsByRepositoryId,
        revisions,
        persistent: false,
        notes: [],
        cleanup: async () => ({ removedPaths: [cwd], retainedPaths: [] }),
      };
    },
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('managed agent runner (real MCP)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await testDb.insert(apiTokens).values({ name: 'runner test token', tokenHash: TOKEN_HASH });
  });

  it('acquires auto-queued backlog work and spawns with the managed prompt', async () => {
    const { folder, key, agentId, repoId } = await seedManagedWork();
    const spawner = new RecordingSpawner();
    spawner.repoId = repoId;
    const runner = makeRunner(spawner, agentId, folder, repoId);

    const summary = await runner.pollOnce();
    expect(summary.claimed).toBe(1);
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.prompt).toContain(`Issue ${key}: Fix login`);
    expect(spawner.calls[0]!.prompt).toContain('managed runner child');

    const detail = await createIssuesService(testDb).getIssueByKey(key);
    expect(['review', 'done']).toContain(detail.status);
    expect(detail.assigneeKind).toBe('agent');
  });

  it('re-queues without counting an attempt when a real child hits its account limit', async () => {
    const { folder, key, agentId, repoId } = await seedManagedWork();
    const script = join(makeTempDir('tb-fake-agent-'), 'agent.sh');
    writeFileSync(
      script,
      '#!/bin/sh\ncat >/dev/null\necho "Error: You’ve reached your free Grok Build usage limit for now." >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const real = new NodeAgentSpawner();
    const spawner = new RecordingSpawner();
    const runner = makeRunner(spawner, agentId, folder, repoId);
    spawner.spawn = (request) => {
      spawner.calls.push(request);
      return real.spawn({ ...request, commandTemplate: script });
    };

    const summary = await runner.pollOnce();
    expect(summary.released).toBe(1);
    expect(summary.failed).toBe(0);
    const [order] = await testDb.select().from(workOrders);
    expect(order).toMatchObject({ state: 'retry_wait', consecutiveFailures: 0 });
    const [issue] = await testDb.select().from(issues).where(eq(issues.key, key));
    expect(issue!.status).toBe('todo');

    await runner.pollOnce();
    expect(spawner.calls).toHaveLength(1);
  });

  it('submits the outcome a real child wrote before exiting nonzero', async () => {
    const { folder, key, agentId, repoId } = await seedManagedWork();
    const script = join(makeTempDir('tb-fake-agent-'), 'agent.mjs');
    writeFileSync(
      script,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.TASKBOARD_RESULT_PATH, JSON.stringify({
  run_id: Number(process.env.TASKBOARD_RUN_ID),
  type: 'submission',
  submission: {
    summary: 'Finished before the CLI gave up',
    checks: [{ criterion_id: 'c1', result: 'pass', evidence: 'ok' }],
    artifacts: [{ role: 'pr', kind: 'pr', value: 'https://github.com/acme/app/pull/1', repository_id: ${repoId}, head_sha: '${'a'.repeat(40)}' }],
  },
}));
console.error('Error: the wait for background work ran out after 600s');
process.exit(1);
`,
      { mode: 0o755 },
    );
    const real = new NodeAgentSpawner();
    const spawner = new RecordingSpawner();
    const runner = makeRunner(spawner, agentId, folder, repoId);
    spawner.spawn = (request) => real.spawn({ ...request, commandTemplate: script });

    const summary = await runner.pollOnce();
    expect(summary).toMatchObject({ submitted: 1, failed: 0, released: 0 });
    const [order] = await testDb.select().from(workOrders);
    expect(order!.consecutiveFailures).toBe(0);
    const [issue] = await testDb.select().from(issues).where(eq(issues.key, key));
    expect(['review', 'done']).toContain(issue!.status);
  });

  it('does not spawn while a structured question is open', async () => {
    const { folder, key, agentId, repoId } = await seedManagedWork();
    const issuesSvc = createIssuesService(testDb);
    const detail = await issuesSvc.getIssueByKey(key);
    await testDb.insert(issueQuestions).values({
      issueId: detail.id,
      authorKind: 'agent',
      questionMd: 'Which output format?',
      options: ['CSV'],
      recommendedDefaultMd: 'CSV',
      status: 'open',
    });
    await testDb.update(issues).set({ status: 'blocked' }).where(eq(issues.id, detail.id));

    const spawner = new RecordingSpawner();
    spawner.repoId = repoId;
    const runner = makeRunner(spawner, agentId, folder, repoId);
    await runner.pollOnce();
    expect(spawner.calls).toHaveLength(0);
    expect((await issuesSvc.getIssueByKey(key)).status).toBe('blocked');
  });
});
