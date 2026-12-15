import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createRunner, type RunnerLogger } from '../../runner/src/runner.js';
import { HttpMcpClient } from '../../runner/src/taskboardClient.js';
import type { AgentSpawner, SpawnOutcome, SpawnRequest } from '../../runner/src/spawner.js';
import type { RunnerConfig } from '../../runner/src/config.js';

const RAW_TOKEN = 'tb_runner-integration-token';
const TOKEN_HASH = hashToken(RAW_TOKEN);

type App = ReturnType<typeof createApp>;
let app: App;

const silentLogger: RunnerLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

class RecordingSpawner implements AgentSpawner {
  readonly calls: SpawnRequest[] = [];
  handler: (req: SpawnRequest) => SpawnOutcome = () => ({
    exitCode: 0,
    timedOut: false,
    signal: null,
    stdoutTail: '',
    stderrTail: '',
  });

  async spawn(request: SpawnRequest): Promise<SpawnOutcome> {
    this.calls.push(request);
    return this.handler(request);
  }
}

/**
 * Bridges the runner's HTTP MCP client onto the in-process Hono app, so
 * the test exercises the real MCP transport, token auth, and services
 * without opening a socket.
 */
const fetchFn = (async (input: unknown, init?: RequestInit) => {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request)?.url ?? '';
  return app.request(new URL(raw).pathname, init);
}) as typeof fetch;

function makeRunner(spawner: RecordingSpawner): ReturnType<typeof createRunner> {
  const config: RunnerConfig = {
    baseUrl: 'http://taskboard.test',
    apiToken: RAW_TOKEN,
    agentCommand: 'fake-agent {prompt}',
    pollIntervalMs: 1_000,
    maxConcurrent: 1,
    runTimeoutMs: 60_000,
    maxRetries: 3,
    retryBackoffMs: 0,
    retryMaxBackoffMs: 0,
    killGraceMs: 5,
  };
  return createRunner({
    client: new HttpMcpClient({ baseUrl: config.baseUrl, token: RAW_TOKEN, fetchFn }),
    spawner,
    config,
    logger: silentLogger,
    exists: existsSync,
    homeDir: homedir(),
    cwd: process.cwd(),
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seedTodoAgentIssue(): Promise<{ folder: string; key: string }> {
  const folder = mkdtempSync(join(tmpdir(), 'tb-runner-integration-'));
  tempDirs.push(folder);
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
  const issue = await createIssuesService(testDb).createIssue({
    projectId: project.id,
    title: 'Fix login',
    descriptionMd: 'Users cannot log in',
    repositoryIds: [repo.id],
    assigneeKind: 'agent',
  });
  // Issues are created in `backlog`; the runner polls `todo`.
  await createIssuesService(testDb).updateIssue(issue.id, { status: 'todo' });
  return { folder, key: issue.key };
}

async function issueComments(key: string) {
  const detail = await createIssuesService(testDb).getIssueByKey(key);
  return {
    status: detail.status,
    assigneeKind: detail.assigneeKind,
    comments: detail.timeline
      .filter((t) => t.kind === 'comment')
      .map((t) => (t.kind === 'comment' ? t.comment : null))
      .filter((c): c is NonNullable<typeof c> => c !== null),
  };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('external agent runner (real MCP)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await testDb.insert(apiTokens).values({ name: 'runner test token', tokenHash: TOKEN_HASH });
  });

  it('claims a todo+agent issue over MCP and spawns with context; a crash releases it back to todo', async () => {
    const { folder, key } = await seedTodoAgentIssue();
    const spawner = new RecordingSpawner();
    const runner = makeRunner(spawner);

    const happy = await runner.pollOnce();
    expect(happy.claimed).toBe(1);
    expect(happy.spawned).toBe(1);
    expect(happy.clean).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.cwd).toBe(folder);
    expect(spawner.calls[0]!.prompt).toContain(`Issue ${key}: Fix login`);
    expect(spawner.calls[0]!.prompt).toContain('Work only in the repositories listed above');
    expect(spawner.calls[0]!.prompt).toContain(`folder_hint: ${folder}`);

    let state = await issueComments(key);
    expect(state.status).toBe('in_progress');
    expect(state.assigneeKind).toBe('agent');

    // Requeue (as a human would) and make the next run crash.
    const issues = createIssuesService(testDb);
    const detail = await issues.getIssueByKey(key);
    await issues.updateIssue(detail.id, { status: 'todo' });
    spawner.handler = () => ({
      exitCode: 1,
      timedOut: false,
      signal: null,
      stdoutTail: '',
      stderrTail: 'kaboom',
    });

    const crashed = await runner.pollOnce();
    expect(crashed.failed).toBe(1);
    state = await issueComments(key);
    expect(state.status).toBe('todo');
    const failure = state.comments.at(-1);
    expect(failure?.authorKind).toBe('agent');
    expect(failure?.bodyMd).toContain('attempt 1/3');
    expect(failure?.bodyMd).toContain('kaboom');
  });

  it('spawns with the server prompt verbatim (parent/sibling, answered question, recent comment)', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tb-runner-prompt-'));
    tempDirs.push(folder);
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
    const issues = createIssuesService(testDb);
    const parent = await issues.createIssue({ projectId: project.id, title: 'Parent epic' });
    const target = await issues.createIssue({
      projectId: parent.projectId,
      parentId: parent.id,
      title: 'Export reports',
      repositoryIds: [repo.id],
      assigneeKind: 'agent',
    });
    const sibling = await issues.createIssue({
      projectId: parent.projectId,
      parentId: parent.id,
      title: 'Sibling task',
    });
    await issues.askQuestion(target.key, {
      questionMd: 'Which output format?',
      options: ['OUTPUT_CSV_ONLY', 'OUTPUT_JSON'],
      recommendedDefaultMd: 'OUTPUT_CSV_ONLY',
    });
    await issues.answerQuestion(target.key, { answerMd: 'OUTPUT_CSV_ONLY' });
    await issues.addComment(target.id, {
      authorKind: 'user',
      bodyMd: 'Runner recent marker: columns stay stable',
    });
    // Answering moved the issue blocked -> todo; the runner polls todo+agent.
    expect((await issues.getIssueByKey(target.key)).status).toBe('todo');

    const spawner = new RecordingSpawner();
    const runner = makeRunner(spawner);
    const summary = await runner.pollOnce();
    expect(summary.claimed).toBe(1);
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    // What the spawner receives is written to the child's stdin verbatim
    // (see NodeAgentSpawner), so prompt equality here is stdin equality.
    const spawnedPrompt = spawner.calls[0]!.prompt;
    expect(spawnedPrompt).toContain('OUTPUT_CSV_ONLY');
    expect(spawnedPrompt).toContain('Parent issue:');
    expect(spawnedPrompt).toContain('Sibling sub-issues:');
    expect(spawnedPrompt).toContain(`${sibling.key}: Sibling task`);
    expect(spawnedPrompt).toContain('Runner recent marker: columns stay stable');

    const client = new HttpMcpClient({ baseUrl: 'http://taskboard.test', token: RAW_TOKEN, fetchFn });
    const context = await client.getIssueContext(target.key);
    expect(spawnedPrompt).toBe(context.prompt);
  });

  it('resumes a blocked issue over MCP only after a new user comment', async () => {
    const { key } = await seedTodoAgentIssue();
    const issues = createIssuesService(testDb);
    const detail = await issues.getIssueByKey(key);
    await issues.addComment(detail.id, {
      authorKind: 'agent',
      bodyMd: 'Question: password login or SSO?',
    });
    await issues.updateIssue(detail.id, { status: 'blocked', assigneeKind: 'agent' });

    const spawner = new RecordingSpawner();
    const runner = makeRunner(spawner);

    let summary = await runner.pollOnce();
    expect(summary.resumed).toBe(0);
    expect(spawner.calls).toHaveLength(0);

    await issues.addComment(detail.id, {
      authorKind: 'user',
      bodyMd: 'Password login is broken.',
    });
    summary = await runner.pollOnce();
    expect(summary.resumed).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.prompt).toContain('Password login is broken.');

    const state = await issueComments(key);
    expect(state.status).toBe('in_progress');
  });
});
