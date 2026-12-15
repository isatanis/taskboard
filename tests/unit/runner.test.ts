import { describe, it, expect } from 'vitest';
import { parseRunnerConfig, type RunnerConfig } from '../../runner/src/config.js';
import {
  buildChildEnv,
  createRunner,
  type RunnerLogger,
} from '../../runner/src/runner.js';
import {
  expandHome,
  fallbackFolderName,
  resolveRepoFolder,
} from '../../runner/src/prompt.js';
import type { AgentSpawner, SpawnOutcome, SpawnRequest } from '../../runner/src/spawner.js';
import {
  ClaimConflictError,
  HttpMcpClient,
  TaskboardHttpError,
  isClaimConflict,
  type CapabilitiesPayload,
  type CommentPayload,
  type ContextRepositoryPayload,
  type IssueContextPayload,
  type IssueDetailPayload,
  type TaskboardClient,
} from '../../runner/src/taskboardClient.js';

/** Tools a capable server must advertise (mirrors the runner's requirement). */
const CAPABLE_TOOLS = [
  'add_comment',
  'claim_issue',
  'get_capabilities',
  'get_issue',
  'get_issue_context',
  'list_issues',
  'update_issue',
];

function capablePayload(overrides: Partial<CapabilitiesPayload> = {}): CapabilitiesPayload {
  return {
    protocolVersion: 1,
    features: ['server_prompt', 'structured_questions'],
    tools: [...CAPABLE_TOOLS],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Fakes: an in-memory Taskboard (mirroring claim semantics) and a scripted
// spawner, so the runner core is testable with no server, DB, or agent CLI.
// ---------------------------------------------------------------------------

interface FakeIssue {
  key: string;
  title: string;
  status: string;
  assigneeKind: string;
  repositories: ContextRepositoryPayload[];
  comments: CommentPayload[];
}

class FakeTaskboard implements TaskboardClient {
  readonly issues = new Map<string, FakeIssue>();
  /** Keys whose claim loses a simulated race after listing. */
  readonly claimConflicts = new Set<string>();
  /** Simulated server tool list; omit 'get_capabilities' to act like an old server. */
  advertisedTools: string[] = [...CAPABLE_TOOLS];
  capabilities: CapabilitiesPayload = capablePayload();
  #nextCommentId = 1;

  addIssue(issue: FakeIssue): void {
    this.issues.set(issue.key, issue);
  }

  addUserComment(key: string, bodyMd: string): CommentPayload {
    return this.#addComment(key, 'user', bodyMd);
  }

  addAgentComment(key: string, bodyMd: string): CommentPayload {
    return this.#addComment(key, 'agent', bodyMd);
  }

  #addComment(key: string, authorKind: string, bodyMd: string): CommentPayload {
    const issue = this.issues.get(key);
    if (!issue) throw new Error(`unknown fake issue ${key}`);
    const comment: CommentPayload = {
      id: this.#nextCommentId++,
      authorKind,
      bodyMd,
      createdAt: new Date().toISOString(),
    };
    issue.comments.push(comment);
    return comment;
  }

  #require(key: string): FakeIssue {
    const issue = this.issues.get(key);
    if (!issue) throw new Error(`Issue ${key} not found`);
    return issue;
  }

  #detail(issue: FakeIssue): IssueDetailPayload {
    return {
      key: issue.key,
      title: issue.title,
      status: issue.status,
      assigneeKind: issue.assigneeKind,
      timeline: issue.comments.map((comment) => ({ kind: 'comment' as const, comment })),
    };
  }

  async listIssues(filter: { status?: string; assigneeKind?: string }) {
    return [...this.issues.values()]
      .filter((i) => filter.status === undefined || i.status === filter.status)
      .filter((i) => filter.assigneeKind === undefined || i.assigneeKind === filter.assigneeKind)
      .map((i) => ({ key: i.key, title: i.title, status: i.status, assigneeKind: i.assigneeKind }));
  }

  async claimIssue(issueKey: string): Promise<IssueDetailPayload> {
    const issue = this.#require(issueKey);
    if (this.claimConflicts.has(issueKey) || (issue.status !== 'todo' && issue.status !== 'backlog')) {
      throw new ClaimConflictError(
        issueKey,
        `Issue ${issueKey} cannot be claimed from status ${issue.status}`,
      );
    }
    issue.status = 'in_progress';
    issue.assigneeKind = 'agent';
    return this.#detail(issue);
  }

  async listTools(): Promise<string[]> {
    return [...this.advertisedTools];
  }

  async getCapabilities(): Promise<CapabilitiesPayload> {
    return { ...this.capabilities, features: [...this.capabilities.features], tools: [...this.capabilities.tools] };
  }

  async getIssueContext(issueKey: string): Promise<IssueContextPayload> {
    const issue = this.#require(issueKey);
    const instruction = `INSTRUCTION for ${issue.key}: work in bounded scope`;
    const recentComments = issue.comments.slice(-10);
    // The fake plays the server: `prompt` is the one authoritative rendering
    // the runner must spawn verbatim — its distinctive first line is not
    // something the old local renderer could have produced.
    const prompt = [
      `SERVER-RENDERED PROMPT ${issue.key}`,
      ...recentComments.map((c) => `Recent comment: ${c.bodyMd}`),
      instruction,
    ].join('\n');
    return {
      issue: {
        key: issue.key,
        title: issue.title,
        descriptionMd: `Description of ${issue.key}`,
        acceptanceCriteriaMd: 'It works',
        status: issue.status,
        priority: 'high',
      },
      repositories: issue.repositories,
      pullRequests: [],
      recentComments,
      instruction,
      prompt,
    };
  }

  async getIssue(issueKey: string): Promise<IssueDetailPayload> {
    return this.#detail(this.#require(issueKey));
  }

  async addComment(issueKey: string, bodyMd: string): Promise<CommentPayload> {
    return this.#addComment(issueKey, 'agent', bodyMd);
  }

  async updateIssue(
    issueKey: string,
    patch: { status?: string; assigneeKind?: string },
  ): Promise<IssueDetailPayload> {
    const issue = this.#require(issueKey);
    if (patch.status !== undefined) issue.status = patch.status;
    if (patch.assigneeKind !== undefined) issue.assigneeKind = patch.assigneeKind;
    return this.#detail(issue);
  }
}

type SpawnHandler = (req: SpawnRequest) => SpawnOutcome | Promise<SpawnOutcome>;

class FakeSpawner implements AgentSpawner {
  readonly calls: SpawnRequest[] = [];
  handler: SpawnHandler = () => okOutcome();

  async spawn(request: SpawnRequest): Promise<SpawnOutcome> {
    this.calls.push(request);
    return this.handler(request);
  }
}

function okOutcome(): SpawnOutcome {
  return { exitCode: 0, timedOut: false, signal: null, stdoutTail: '', stderrTail: '' };
}

function crashOutcome(stderrTail = 'boom'): SpawnOutcome {
  return { exitCode: 1, timedOut: false, signal: null, stdoutTail: '', stderrTail };
}

function timeoutOutcome(): SpawnOutcome {
  return { exitCode: null, timedOut: true, signal: 'SIGTERM', stdoutTail: '', stderrTail: '' };
}

function makeConfig(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    baseUrl: 'http://taskboard.test:8787',
    apiToken: 'tb_runner-test-token',
    agentCommand: 'fake-agent {prompt}',
    pollIntervalMs: 1_000,
    maxConcurrent: 1,
    runTimeoutMs: 60_000,
    maxRetries: 3,
    retryBackoffMs: 0,
    retryMaxBackoffMs: 0,
    killGraceMs: 5,
    ...overrides,
  };
}

function collectingLogger(): RunnerLogger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}

function repoWithHint(folderHint: string | null): ContextRepositoryPayload {
  return {
    id: 41,
    slug: 'app',
    name: 'App',
    githubFullName: 'octo/app',
    folderHint,
    defaultBranch: 'main',
  };
}

function seedIssue(
  fake: FakeTaskboard,
  overrides: Partial<FakeIssue> = {},
): FakeIssue {
  const issue: FakeIssue = {
    key: 'IS-1',
    title: 'Fix login',
    status: 'todo',
    assigneeKind: 'agent',
    repositories: [repoWithHint('/work/app')],
    comments: [],
    ...overrides,
  };
  fake.addIssue(issue);
  return issue;
}

function makeRunner(
  fake: FakeTaskboard,
  spawner: FakeSpawner,
  opts: {
    config?: Partial<RunnerConfig>;
    existingPaths?: Set<string>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    logger?: RunnerLogger;
  } = {},
) {
  const existing = opts.existingPaths ?? new Set(['/work/app']);
  return createRunner({
    client: fake,
    spawner,
    config: makeConfig(opts.config),
    logger: opts.logger ?? collectingLogger(),
    now: opts.now,
    sleep: opts.sleep,
    exists: (p) => existing.has(p),
    homeDir: '/home/tester',
    cwd: '/work',
    childEnv: { RUNNER_API_TOKEN: 'tb_runner-test-token', KEEP_ME: 'yes' },
  });
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

describe('parseRunnerConfig', () => {
  const baseEnv = {
    RUNNER_API_TOKEN: 'tb_test-token',
    RUNNER_AGENT_COMMAND: 'fake-agent {prompt}',
  };

  it('applies documented defaults', () => {
    const config = parseRunnerConfig({ ...baseEnv });
    expect(config.baseUrl).toBe('http://localhost:8787');
    expect(config.pollIntervalMs).toBe(30_000);
    expect(config.maxConcurrent).toBe(1);
    expect(config.runTimeoutMs).toBe(30 * 60_000);
    expect(config.maxRetries).toBe(3);
    expect(config.workspaceRoot).toBeUndefined();
  });

  it('parses overrides and strips trailing slashes from the base URL', () => {
    const config = parseRunnerConfig({
      ...baseEnv,
      RUNNER_BASE_URL: 'https://board.example.com:8443/',
      RUNNER_POLL_INTERVAL_MS: '5000',
      RUNNER_MAX_CONCURRENT: '2',
      RUNNER_WORKSPACE_ROOT: '/home/tester/Projects',
    });
    expect(config.baseUrl).toBe('https://board.example.com:8443');
    expect(config.pollIntervalMs).toBe(5_000);
    expect(config.maxConcurrent).toBe(2);
    expect(config.workspaceRoot).toBe('/home/tester/Projects');
  });

  it('requires a token and an agent command, naming the variable', () => {
    expect(() => parseRunnerConfig({ RUNNER_AGENT_COMMAND: 'x' })).toThrow(/RUNNER_API_TOKEN/);
    expect(() => parseRunnerConfig({ RUNNER_API_TOKEN: 'tb_x' })).toThrow(
      /RUNNER_AGENT_COMMAND/,
    );
  });

  it('rejects a non-tb_ token without echoing its value', () => {
    let message = '';
    try {
      parseRunnerConfig({ ...baseEnv, RUNNER_API_TOKEN: 'super-secret-value' });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('tb_');
    expect(message).not.toContain('super-secret-value');
  });

  it('rejects invalid numeric values', () => {
    expect(() =>
      parseRunnerConfig({ ...baseEnv, RUNNER_POLL_INTERVAL_MS: 'soon' }),
    ).toThrow(/RUNNER_POLL_INTERVAL_MS/);
    expect(() =>
      parseRunnerConfig({ ...baseEnv, RUNNER_MAX_CONCURRENT: '0' }),
    ).toThrow(/RUNNER_MAX_CONCURRENT/);
  });

  it('treats empty strings as unset', () => {
    const config = parseRunnerConfig({ ...baseEnv, RUNNER_BASE_URL: '  ' });
    expect(config.baseUrl).toBe('http://localhost:8787');
  });
});

// ---------------------------------------------------------------------------
// HttpMcpClient over a fake transport
// ---------------------------------------------------------------------------

describe('HttpMcpClient', () => {
  const token = 'tb_client-test-token';

  function fakeFetch(
    respond: (body: Record<string, unknown>) => Response,
  ): { fetchFn: typeof fetch; requests: Array<{ url: string; body: Record<string, any>; headers: Record<string, string> }> } {
    const requests: Array<{ url: string; body: Record<string, any>; headers: Record<string, string> }> = [];
    const fetchFn = (async (input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      requests.push({ url: String(input), body, headers: (init?.headers ?? {}) as Record<string, string> });
      return respond(body);
    }) as typeof fetch;
    return { fetchFn, requests };
  }

  function toolResultResponse(structured: object, id: unknown): Response {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(structured) }],
          structuredContent: structured,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }

  it('sends bearer-authenticated tools/call requests to /mcp and parses structured content', async () => {
    const { fetchFn, requests } = fakeFetch((body) =>
      toolResultResponse({ issues: [{ key: 'IS-1', title: 'T', status: 'todo' }] }, body.id),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test:8787/', token, fetchFn });
    const issues = await client.listIssues({ status: 'todo', assigneeKind: 'agent' });

    expect(issues).toEqual([{ key: 'IS-1', title: 'T', status: 'todo' }]);
    expect(requests[0]!.url).toBe('http://board.test:8787/mcp');
    expect(requests[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(requests[0]!.body.method).toBe('tools/call');
    expect(requests[0]!.body.params).toEqual({
      name: 'list_issues',
      arguments: { status: 'todo', assignee_kind: 'agent' },
    });
  });

  it('parses SSE-framed JSON-RPC responses', async () => {
    const { fetchFn } = fakeFetch((body) => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { issues: [] } },
      });
      return new Response(`event: message\ndata: ${payload}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.listIssues({ status: 'todo' })).resolves.toEqual([]);
  });

  it('maps a claim tool error to ClaimConflictError (lost race, not HTTP 409)', async () => {
    const { fetchFn } = fakeFetch((body) =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: 'Issue IS-1 cannot be claimed from status in_progress' }],
            isError: true,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    const err = await client.claimIssue('IS-1').catch((e: unknown) => e);
    expect(isClaimConflict(err)).toBe(true);
    expect(err).toBeInstanceOf(ClaimConflictError);
  });

  it('maps HTTP 409 on claim to ClaimConflictError', async () => {
    const { fetchFn } = fakeFetch(() => new Response('conflict', { status: 409 }));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.claimIssue('IS-1')).rejects.toSatisfy(isClaimConflict);
  });

  it('listTools sends tools/list and returns the advertised tool names', async () => {
    // A real `tools/list` result carries `tools` directly under `result`
    // (no structuredContent wrapper like tools/call).
    const { fetchFn, requests } = fakeFetch((body) =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: CAPABLE_TOOLS.map((name) => ({ name })) },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.listTools()).resolves.toEqual(CAPABLE_TOOLS);
    expect(requests[0]!.body.method).toBe('tools/list');
  });

  it('getCapabilities calls get_capabilities and returns the validated payload', async () => {
    const payload = capablePayload();
    const { fetchFn, requests } = fakeFetch((body) => toolResultResponse(payload, body.id));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).resolves.toEqual(payload);
    expect(requests[0]!.body.method).toBe('tools/call');
    expect(requests[0]!.body.params).toEqual({ name: 'get_capabilities', arguments: {} });
  });

  it('getCapabilities rejects a malformed payload missing features/tools', async () => {
    const { fetchFn } = fakeFetch((body) =>
      toolResultResponse({ protocolVersion: 1 }, body.id),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).rejects.toThrow(/capabilit/i);
  });

  it('getCapabilities rejects a mismatched protocolVersion', async () => {
    const { fetchFn } = fakeFetch((body) =>
      toolResultResponse(capablePayload({ protocolVersion: 2 }), body.id),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).rejects.toThrow(/capabilit/i);
  });

  it('getIssueContext rejects a response with a missing prompt (old server shape)', async () => {
    const { fetchFn } = fakeFetch((body) =>
      toolResultResponse(
        {
          issue: { key: 'IS-1', title: 'T', descriptionMd: '', acceptanceCriteriaMd: null, status: 'todo', priority: 'none' },
          repositories: [],
          pullRequests: [],
          recentComments: [],
          instruction: 'instr',
        },
        body.id,
      ),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getIssueContext('IS-1')).rejects.toThrow(/prompt/);
  });

  it('getIssueContext rejects an empty prompt and repositories without id/slug', async () => {
    const emptyPrompt = fakeFetch((body) =>
      toolResultResponse({ prompt: '  ', repositories: [] }, body.id),
    );
    const clientA = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn: emptyPrompt.fetchFn });
    await expect(clientA.getIssueContext('IS-1')).rejects.toThrow(/prompt/);

    const noSlug = fakeFetch((body) =>
      toolResultResponse(
        {
          prompt: 'SERVER PROMPT',
          repositories: [{ name: 'App', githubFullName: null, folderHint: null, defaultBranch: 'main' }],
        },
        body.id,
      ),
    );
    const clientB = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn: noSlug.fetchFn });
    await expect(clientB.getIssueContext('IS-1')).rejects.toThrow(/slug|repositories/);
  });

  it('getIssueContext returns a well-formed server payload (prompt preserved verbatim)', async () => {
    const payload = {
      issue: { key: 'IS-1', title: 'T', descriptionMd: '', acceptanceCriteriaMd: null, status: 'todo', priority: 'none' },
      repositories: [{ id: 3, slug: 'app', name: 'App', githubFullName: 'octo/app', folderHint: '/work/app', defaultBranch: 'main' }],
      pullRequests: [],
      recentComments: [],
      instruction: 'instr',
      prompt: 'SERVER-RENDERED PROMPT IS-1\nanswered: OUTPUT_CSV_ONLY',
    };
    const { fetchFn } = fakeFetch((body) => toolResultResponse(payload, body.id));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    const ctx = await client.getIssueContext('IS-1');
    expect(ctx.prompt).toBe('SERVER-RENDERED PROMPT IS-1\nanswered: OUTPUT_CSV_ONLY');
    expect(ctx.repositories[0]).toMatchObject({ id: 3, slug: 'app' });
  });

  it('maps 401 without leaking the token into the error', async () => {
    const { fetchFn } = fakeFetch(() => new Response('{}', { status: 401 }));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    const err = await client.listIssues({ status: 'todo' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TaskboardHttpError);
    expect((err as Error).message).not.toContain(token);
    expect((err as Error).message).toContain('RUNNER_API_TOKEN');
  });
});

// ---------------------------------------------------------------------------
// Folder resolution + prompt rendering
// ---------------------------------------------------------------------------

describe('resolveRepoFolder', () => {
  const ctx = (repos: ContextRepositoryPayload[]): IssueContextPayload => ({
    issue: { key: 'IS-1', title: 'T', descriptionMd: '', acceptanceCriteriaMd: null, status: 'todo', priority: 'none' },
    repositories: repos,
    pullRequests: [],
    recentComments: [],
    instruction: 'instr',
    prompt: 'SERVER-RENDERED PROMPT IS-1',
  });
  const opts = (exists: (p: string) => boolean) => ({
    workspaceRoot: '/work',
    homeDir: '/home/tester',
    cwd: '/elsewhere',
    exists,
  });

  it('expands ~ in folder_hint', () => {
    const result = resolveRepoFolder(
      ctx([repoWithHint('~/Projects/app')]),
      opts((p) => p === '/home/tester/Projects/app'),
    );
    expect(result).toEqual(expect.objectContaining({ ok: true, path: '/home/tester/Projects/app' }));
  });

  it('resolves a relative folder_hint under the workspace root', () => {
    const result = resolveRepoFolder(ctx([repoWithHint('app')]), opts((p) => p === '/work/app'));
    expect(result).toEqual(expect.objectContaining({ ok: true, path: '/work/app', source: 'folderHint' }));
  });

  it('falls back to workspace/<slug> when no hint is set (server slug wins)', () => {
    const result = resolveRepoFolder(
      ctx([{ id: 9, slug: 'taskboard', name: 'Taskboard', githubFullName: 'isatanis/taskboard', folderHint: null, defaultBranch: 'main' }]),
      opts((p) => p === '/work/taskboard'),
    );
    expect(result).toEqual(expect.objectContaining({ ok: true, path: '/work/taskboard', source: 'workspace' }));
  });

  it('prefers the server slug over the GitHub name and the display name', () => {
    const repo: ContextRepositoryPayload = {
      id: 7,
      slug: 'repo-slug',
      name: 'Display Name',
      githubFullName: 'octo/other-name',
      folderHint: null,
      defaultBranch: 'main',
    };
    expect(fallbackFolderName(repo)).toBe('repo-slug');
    const result = resolveRepoFolder(ctx([repo]), opts((p) => p === '/work/repo-slug'));
    expect(result).toEqual(expect.objectContaining({ ok: true, path: '/work/repo-slug', source: 'workspace' }));
  });

  it('falls back to the GitHub repo segment, then the slugified display name, when slug is empty', () => {
    const base: ContextRepositoryPayload = {
      id: 7,
      slug: '',
      name: 'Display Name',
      githubFullName: 'octo/other-name',
      folderHint: null,
      defaultBranch: 'main',
    };
    expect(fallbackFolderName(base)).toBe('other-name');
    expect(fallbackFolderName({ ...base, githubFullName: null })).toBe('display-name');
  });

  it('fails (no silent fallback) when a set hint does not exist', () => {
    const result = resolveRepoFolder(ctx([repoWithHint('/missing/app')]), opts(() => false));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('/missing/app');
  });

  it('fails when no repository is linked or the fallback folder is missing', () => {
    expect(resolveRepoFolder(ctx([]), opts(() => true)).ok).toBe(false);
    const result = resolveRepoFolder(ctx([repoWithHint(null)]), opts(() => false));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('/work/app');
  });

  it('expandHome only expands a leading ~', () => {
    expect(expandHome('~', '/home/tester')).toBe('/home/tester');
    expect(expandHome('~/x', '/home/tester')).toBe('/home/tester/x');
    expect(expandHome('/abs/~x', '/home/tester')).toBe('/abs/~x');
  });
});

// There is no runner-side prompt renderer anymore: the server's
// `get_issue_context.prompt` is authoritative and spawned verbatim
// (asserted in the runner-core tests below).

// ---------------------------------------------------------------------------
// Runner core with fake client + fake spawner
// ---------------------------------------------------------------------------

describe('runner core', () => {
  it('picks up a todo+agent issue, claims it, and spawns the agent with the context prompt', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake);
    const spawner = new FakeSpawner();
    spawner.handler = async (req) => {
      await fake.addComment(req.issueKey, 'Done: PR opened');
      return okOutcome();
    };
    const runner = makeRunner(fake, spawner);
    // Captured pre-poll: the fake handler comments during the run, which
    // would change a post-poll rendering.
    const serverPrompt = (await fake.getIssueContext('IS-1')).prompt;

    const summary = await runner.pollOnce();

    expect(summary.claimed).toBe(1);
    expect(summary.spawned).toBe(1);
    expect(summary.clean).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    const call = spawner.calls[0]!;
    expect(call.cwd).toBe('/work/app');
    expect(call.folder).toBe('/work/app');
    // The spawn prompt is the server-rendered `prompt` field verbatim —
    // the runner must not re-render or augment it locally.
    expect(call.prompt).toBe(serverPrompt);
    expect(call.prompt).toContain('SERVER-RENDERED PROMPT IS-1');
    expect(call.prompt).toContain('INSTRUCTION for IS-1');
    expect(call.env.TASKBOARD_ISSUE_KEY).toBe('IS-1');
    expect(call.env.KEEP_ME).toBe('yes');
    // The runner token must never reach the agent child environment.
    expect(call.env.RUNNER_API_TOKEN).toBeUndefined();
    expect(JSON.stringify(call.env)).not.toContain('tb_runner-test-token');
    expect(fake.issues.get('IS-1')).toMatchObject({ status: 'in_progress', assigneeKind: 'agent' });
  });

  it('fails before claiming when tools/list does not advertise get_capabilities (old server)', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    fake.advertisedTools = fake.advertisedTools.filter((t) => t !== 'get_capabilities');
    const spawner = new FakeSpawner();
    const logger = collectingLogger();
    const runner = makeRunner(fake, spawner, { logger });

    const summary = await runner.pollOnce();

    expect(summary.claimed).toBe(0);
    expect(summary.spawned).toBe(0);
    expect(summary.errors).toBeGreaterThanOrEqual(1);
    expect(spawner.calls).toHaveLength(0);
    expect(issue.status).toBe('todo');
    expect(logger.lines.join('\n')).toContain('get_capabilities');
  });

  it('fails before claiming when get_capabilities lacks a required feature or tool', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    fake.capabilities = capablePayload({ features: ['structured_questions'] });
    const spawner = new FakeSpawner();
    const logger = collectingLogger();
    const runner = makeRunner(fake, spawner, { logger });

    const summary = await runner.pollOnce();

    expect(summary.claimed).toBe(0);
    expect(spawner.calls).toHaveLength(0);
    expect(issue.status).toBe('todo');
    expect(logger.lines.join('\n')).toContain('server_prompt');
  });

  it('skips a lost claim race (409/conflict) without spawning', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake);
    fake.claimConflicts.add('IS-1'); // a second runner claimed it after our list
    const spawner = new FakeSpawner();
    const logger = collectingLogger();
    const runner = makeRunner(fake, spawner, { logger });

    const summary = await runner.pollOnce();

    expect(summary.skippedConflict).toBe(1);
    expect(summary.spawned).toBe(0);
    expect(spawner.calls).toHaveLength(0);
    expect(logger.lines.join('\n')).toContain('claim lost race');
    expect(fake.issues.get('IS-1')!.comments).toHaveLength(0);
    expect(fake.issues.get('IS-1')!.status).toBe('todo');
  });

  it('respects maxConcurrent=1 across todo issues', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake);
    seedIssue(fake, { key: 'IS-2', title: 'Second' });
    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);

    const summary = await runner.pollOnce();
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(1);
  });

  it('resumes a blocked issue only after a new user comment', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake, { status: 'blocked' });
    fake.addAgentComment('IS-1', 'Question: which login path is broken?');
    const spawner = new FakeSpawner();
    spawner.handler = async (req) => {
      // The resumed agent asks a follow-up and blocks again.
      await fake.addComment(req.issueKey, 'Question: is it SSO or password login?');
      await fake.updateIssue(req.issueKey, { status: 'blocked' });
      return okOutcome();
    };
    const runner = makeRunner(fake, spawner);

    // No answer yet: adopted as waiting, never spawned.
    let summary = await runner.pollOnce();
    expect(summary.spawned).toBe(0);
    expect(summary.blockedWaiting).toBeGreaterThanOrEqual(1);
    summary = await runner.pollOnce();
    expect(spawner.calls).toHaveLength(0);

    // Human answers: resume with a fresh session seeded by the context.
    fake.addUserComment('IS-1', 'Password login, please.');
    summary = await runner.pollOnce();
    expect(summary.resumed).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.prompt).toContain('Password login, please.');
    expect(issue.status).toBe('blocked');

    // Blocked again with no new answer: not re-spawned.
    summary = await runner.pollOnce();
    expect(spawner.calls).toHaveLength(1);

    fake.addUserComment('IS-1', 'SSO is fine, focus on password.');
    summary = await runner.pollOnce();
    expect(summary.resumed).toBe(1);
    expect(spawner.calls).toHaveLength(2);
  });

  it('resumes a blocked issue whose answer predates this runner process', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake, { status: 'blocked' });
    fake.addAgentComment('IS-1', 'Question: go ahead?');
    fake.addUserComment('IS-1', 'Yes, proceed.');
    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);

    const summary = await runner.pollOnce();
    expect(summary.resumed).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.prompt).toContain('Yes, proceed.');
  });

  it('releases a crashed run to todo with a failure comment and stops at the retry cap', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    const spawner = new FakeSpawner();
    spawner.handler = () => crashOutcome();
    const runner = makeRunner(fake, spawner, {
      config: { maxRetries: 2, retryBackoffMs: 0, retryMaxBackoffMs: 0 },
    });

    let summary = await runner.pollOnce();
    expect(summary.failed).toBe(1);
    expect(issue.status).toBe('todo');
    expect(issue.comments.at(-1)?.bodyMd).toContain('attempt 1/2');
    expect(issue.comments.at(-1)?.bodyMd).toContain('boom');

    summary = await runner.pollOnce();
    expect(summary.failed).toBe(1);
    // Cap reached: left in_progress for a human instead of looping forever.
    expect(issue.status).toBe('in_progress');
    expect(issue.comments.at(-1)?.bodyMd).toContain('Retry cap reached');
    expect(runner.retryCount('IS-1')).toBe(2);

    summary = await runner.pollOnce();
    expect(summary.spawned).toBe(0);
    expect(spawner.calls).toHaveLength(2);
  });

  it('treats a timed-out run like a crash (failure comment + release)', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    const spawner = new FakeSpawner();
    spawner.handler = () => timeoutOutcome();
    const runner = makeRunner(fake, spawner);

    const summary = await runner.pollOnce();
    expect(summary.failed).toBe(1);
    expect(issue.status).toBe('todo');
    expect(issue.comments.at(-1)?.bodyMd).toContain('timed out');
  });

  it('defers retries until the backoff window has elapsed', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake);
    const spawner = new FakeSpawner();
    spawner.handler = () => crashOutcome();
    let nowMs = 1_000;
    const runner = makeRunner(fake, spawner, {
      config: { maxRetries: 3, retryBackoffMs: 60_000, retryMaxBackoffMs: 60_000 },
      now: () => nowMs,
    });

    await runner.pollOnce();
    expect(spawner.calls).toHaveLength(1);

    const deferred = await runner.pollOnce();
    expect(deferred.deferredBackoff).toBe(1);
    expect(spawner.calls).toHaveLength(1);

    nowMs += 60_001;
    await runner.pollOnce();
    expect(spawner.calls).toHaveLength(2);
  });

  it('blocks (without consuming retries) when the repository folder is missing, then resumes after a reply', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake, { repositories: [repoWithHint('/missing/app')] });
    const spawner = new FakeSpawner();
    const existing = new Set<string>();
    const runner = makeRunner(fake, spawner, { existingPaths: existing });

    let summary = await runner.pollOnce();
    expect(summary.folderBlocked).toBe(1);
    expect(summary.spawned).toBe(0);
    expect(spawner.calls).toHaveLength(0);
    expect(issue.status).toBe('blocked');
    expect(issue.comments.at(-1)?.bodyMd).toContain('Question: runner cannot start');
    expect(runner.retryCount('IS-1')).toBe(0);

    // Not re-spawned (or re-commented) while merely blocked without a reply.
    summary = await runner.pollOnce();
    expect(spawner.calls).toHaveLength(0);
    expect(issue.comments).toHaveLength(1);

    // Human fixes the folder and replies.
    existing.add('/missing/app');
    fake.addUserComment('IS-1', 'Folder created, please retry.');
    summary = await runner.pollOnce();
    expect(summary.resumed).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.cwd).toBe('/missing/app');
  });

  it('run() loops poll cycles until stop()', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake);
    const spawner = new FakeSpawner();
    let runnerRef: ReturnType<typeof createRunner> | undefined;
    let sleeps = 0;
    const runner = makeRunner(fake, spawner, {
      sleep: async () => {
        sleeps++;
        if (sleeps >= 2) runnerRef?.stop();
      },
    });
    runnerRef = runner;

    await runner.run();
    expect(sleeps).toBe(2);
    expect(spawner.calls).toHaveLength(1);
  });
});

describe('buildChildEnv', () => {
  it('strips RUNNER_API_TOKEN and drops undefined values', () => {
    expect(
      buildChildEnv({ RUNNER_API_TOKEN: 'tb_secret', A: '1', B: undefined }),
    ).toEqual({ A: '1' });
  });
});
