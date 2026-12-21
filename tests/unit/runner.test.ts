import { describe, it, expect } from 'vitest';
import {
  parseRepositoryMappings,
  parseRunnerConfig,
  type RunnerConfig,
} from '../../runner/src/config.js';
import {
  buildChildEnv,
  createRunner,
  type RunnerLogger,
} from '../../runner/src/runner.js';
import {
  buildWorkspaceAppendix,
  expandHome,
  fallbackFolderName,
  resolveRepoFolder,
  withWorkspaceAppendix,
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
  'ask_question',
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
    features: ['server_prompt', 'structured_questions', 'conditional_release'],
    tools: [...CAPABLE_TOOLS],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Fakes: an in-memory Taskboard (mirroring claim semantics) and a scripted
// spawner, so the runner core is testable with no server, DB, or agent CLI.
// ---------------------------------------------------------------------------

interface FakeQuestion {
  id: number;
  questionMd: string;
  options: string[];
  recommendedDefaultMd: string | null;
  answerMd: string | null;
  answeredByKind: string | null;
  status: 'open' | 'answered';
  answeredAt: string | null;
  /** Mirrors the server gate: true only when ask moved the issue to blocked. */
  blockedIssue: boolean;
}

interface FakeIssue {
  id: number;
  key: string;
  title: string;
  status: string;
  assigneeKind: string;
  priority: string;
  claimedAt: string | null;
  heartbeatAt: string | null;
  repositories: ContextRepositoryPayload[];
  comments: CommentPayload[];
  questions: FakeQuestion[];
  /** Project execution mode reported in list responses (4C). */
  executionMode?: string;
}

class FakeTaskboard implements TaskboardClient {
  readonly issues = new Map<string, FakeIssue>();
  /** Keys whose claim loses a simulated race after listing. */
  readonly claimConflicts = new Set<string>();
  /** Simulated server tool list; omit 'get_capabilities' to act like an old server. */
  advertisedTools: string[] = [...CAPABLE_TOOLS];
  capabilities: CapabilitiesPayload = capablePayload();
  /** Every updateIssue call, for conditional-release assertions. */
  readonly updateCalls: Array<{ issueKey: string; patch: Record<string, unknown> }> = [];
  /** Counts getIssue detail reads (idle blocked issues must cause none). */
  getIssueCalls = 0;
  /** When set, claims succeed but report no stamp (uncertain outcome). */
  claimStampMissing = false;
  /** When set, an automation-like open question appears right after claim. */
  openQuestionAfterClaim = false;
  /** When set, askQuestion throws like a failed structured-question write. */
  askQuestionFails = false;
  #nextCommentId = 1;
  #nextQuestionId = 1;

  addIssue(issue: FakeIssue): void {
    this.issues.set(issue.key, issue);
  }

  /** Server-shaped ask: blocks + clears the lease only from a non-blocked status. */
  async askQuestion(
    issueKey: string,
    input: { questionMd: string; options?: string[]; recommendedDefaultMd?: string | null },
  ) {
    const issue = this.#require(issueKey);
    if (this.askQuestionFails) {
      throw new Error('structured question write failed');
    }
    if (issue.questions.some((q) => q.status === 'open')) {
      throw new Error(`Issue ${issueKey} already has an open question`);
    }
    const wasBlocked = issue.status === 'blocked';
    const question: FakeQuestion = {
      id: this.#nextQuestionId++,
      questionMd: input.questionMd,
      options: input.options ?? [],
      recommendedDefaultMd: input.recommendedDefaultMd ?? null,
      answerMd: null,
      answeredByKind: null,
      status: 'open',
      answeredAt: null,
      blockedIssue: !wasBlocked,
    };
    issue.questions.push(question);
    if (!wasBlocked) {
      issue.status = 'blocked';
      issue.claimedAt = null;
      issue.heartbeatAt = null;
    }
    return {
      id: question.id,
      issueId: issue.id,
      questionMd: question.questionMd,
      options: [...question.options],
      recommendedDefaultMd: question.recommendedDefaultMd,
      answerMd: null,
      answeredByKind: null,
      status: question.status,
      answeredAt: null,
    };
  }

  /** Server-shaped answer: only a question that blocked the issue returns it to todo. */
  answerQuestion(issueKey: string, answerMd: string): FakeQuestion {
    const issue = this.#require(issueKey);
    const question = [...issue.questions].reverse().find((q) => q.status === 'open');
    if (!question) throw new Error(`Issue ${issueKey} has no open question`);
    question.status = 'answered';
    question.answerMd = answerMd;
    question.answeredByKind = 'user';
    question.answeredAt = new Date().toISOString();
    if (question.blockedIssue && issue.status === 'blocked') {
      issue.status = 'todo';
      issue.claimedAt = null;
      issue.heartbeatAt = null;
    }
    return question;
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
      id: issue.id,
      key: issue.key,
      title: issue.title,
      status: issue.status,
      assigneeKind: issue.assigneeKind,
      priority: issue.priority,
      claimedAt: issue.claimedAt,
      heartbeatAt: issue.heartbeatAt,
      timeline: issue.comments.map((comment) => ({ kind: 'comment' as const, comment })),
    };
  }

  async listIssues(filter: { status?: string; assigneeKind?: string }) {
    return [...this.issues.values()]
      .filter((i) => filter.status === undefined || i.status === filter.status)
      .filter((i) => filter.assigneeKind === undefined || i.assigneeKind === filter.assigneeKind)
      .map((i) => ({
        id: i.id,
        key: i.key,
        title: i.title,
        status: i.status,
        assigneeKind: i.assigneeKind,
        priority: i.priority,
        executionMode: i.executionMode,
      }));
  }

  async claimIssue(issueKey: string): Promise<IssueDetailPayload> {
    const issue = this.#require(issueKey);
    const hasOpenQuestion = issue.questions.some((q) => q.status === 'open');
    if (
      hasOpenQuestion ||
      this.claimConflicts.has(issueKey) ||
      (issue.status !== 'todo' && issue.status !== 'backlog')
    ) {
      throw new ClaimConflictError(
        issueKey,
        `Issue ${issueKey} cannot be claimed from status ${issue.status}`,
      );
    }
    issue.status = 'in_progress';
    issue.assigneeKind = 'agent';
    const stamp = new Date().toISOString();
    issue.claimedAt = this.claimStampMissing ? null : stamp;
    issue.heartbeatAt = stamp;
    if (this.openQuestionAfterClaim) {
      issue.questions.push({
        id: this.#nextQuestionId++,
        questionMd: 'Automation asked?',
        options: [],
        recommendedDefaultMd: null,
        answerMd: null,
        answeredByKind: null,
        status: 'open',
        answeredAt: null,
        blockedIssue: false,
      });
    }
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
    const pending = issue.questions.find((q) => q.status === 'open') ?? null;
    const lastAnswered =
      [...issue.questions].reverse().find((q) => q.status === 'answered') ?? null;
    const toPayload = (q: FakeQuestion) => ({
      id: q.id,
      issueId: issue.id,
      questionMd: q.questionMd,
      options: [...q.options],
      recommendedDefaultMd: q.recommendedDefaultMd,
      answerMd: q.answerMd,
      answeredByKind: q.answeredByKind,
      status: q.status,
      answeredAt: q.answeredAt,
    });
    // The fake plays the server: `prompt` is the one authoritative rendering
    // the runner must spawn verbatim — its distinctive first line is not
    // something the old local renderer could have produced.
    const prompt = [
      `SERVER-RENDERED PROMPT ${issue.key}`,
      ...(lastAnswered
        ? [
            'Last answered question:',
            `Q: ${lastAnswered.questionMd}`,
            `A (user): ${lastAnswered.answerMd ?? ''}`,
          ]
        : []),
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
        priority: issue.priority,
      },
      repositories: issue.repositories,
      pullRequests: [],
      pendingQuestion: pending ? toPayload(pending) : null,
      lastAnsweredQuestion: lastAnswered ? toPayload(lastAnswered) : null,
      recentComments,
      instruction,
      prompt,
    };
  }

  async getIssue(issueKey: string): Promise<IssueDetailPayload> {
    this.getIssueCalls++;
    return this.#detail(this.#require(issueKey));
  }

  async addComment(issueKey: string, bodyMd: string): Promise<CommentPayload> {
    return this.#addComment(issueKey, 'agent', bodyMd);
  }

  async updateIssue(
    issueKey: string,
    patch: { status?: string; assigneeKind?: string; ifClaimedAt?: string },
  ): Promise<IssueDetailPayload> {
    const issue = this.#require(issueKey);
    this.updateCalls.push({ issueKey, patch: { ...patch } });
    if (patch.ifClaimedAt !== undefined) {
      // Mirror the server conditional release: todo only, exact stamp,
      // still in_progress/agent, no open question — otherwise refuse.
      const hasOpenQuestion = issue.questions.some((q) => q.status === 'open');
      if (
        patch.status !== 'todo' ||
        issue.status !== 'in_progress' ||
        issue.assigneeKind !== 'agent' ||
        issue.claimedAt === null ||
        issue.claimedAt !== patch.ifClaimedAt ||
        hasOpenQuestion
      ) {
        throw new Error(
          `Issue ${issueKey} conditional release refused: claim changed, cancelled, or completed; owner review required`,
        );
      }
      issue.status = 'todo';
      issue.claimedAt = null;
      issue.heartbeatAt = null;
      return this.#detail(issue);
    }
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
    repositories: overrides.repositories ?? [],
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
  const key = overrides.key ?? 'IS-1';
  const numericId = Number(key.split('-').pop() ?? '1');
  const issue: FakeIssue = {
    id: Number.isFinite(numericId) ? numericId : 1,
    key,
    title: 'Fix login',
    status: 'todo',
    assigneeKind: 'agent',
    priority: 'high',
    claimedAt: null,
    heartbeatAt: null,
    repositories: [repoWithHint('/work/app')],
    comments: [],
    questions: [],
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
    RUNNER_AGENT_ID: '1',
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

  it('parses the managed repository allowlist and workspace root', () => {
    const config = parseRunnerConfig({
      ...baseEnv,
      RUNNER_MANAGED_WORKSPACE_ROOT: '/srv/taskboard-runs',
      RUNNER_REPOSITORIES: JSON.stringify([
        { id: 7, path: '~/Projects/app', expectedRemote: 'https://github.com/octo/app.git' },
        { id: 8, path: '/srv/lib', expectedRemote: '/srv/remotes/lib.git' },
      ]),
    });
    expect(config.managedWorkspaceRoot).toBe('/srv/taskboard-runs');
    expect(config.repositories).toEqual([
      { id: 7, path: '~/Projects/app', expectedRemote: 'https://github.com/octo/app.git' },
      { id: 8, path: '/srv/lib', expectedRemote: '/srv/remotes/lib.git' },
    ]);
    // `path` is optional: such a repository is cloned from its remote.
    const cloned = parseRepositoryMappings(
      JSON.stringify([{ id: 9, expectedRemote: 'https://github.com/octo/other.git' }]),
    );
    expect(cloned).toEqual([{ id: 9, expectedRemote: 'https://github.com/octo/other.git' }]);
    // Legacy-only setups may omit both entirely.
    const legacy = parseRunnerConfig({ ...baseEnv });
    expect(legacy.repositories).toEqual([]);
    expect(legacy.managedWorkspaceRoot).toBeUndefined();
  });

  it('rejects malformed RUNNER_REPOSITORIES without echoing entry values', () => {
    expect(() => parseRepositoryMappings('not json')).toThrow(/RUNNER_REPOSITORIES/);
    expect(() => parseRepositoryMappings('{"id":7}')).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(JSON.stringify([{ id: 0, path: '/x', expectedRemote: 'r' }])),
    ).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(JSON.stringify([{ id: 7, path: ' ', expectedRemote: 'r' }])),
    ).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(JSON.stringify([{ id: 7, path: 5, expectedRemote: 'r' }])),
    ).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(
        JSON.stringify([
          { id: 7, path: '/x', expectedRemote: 'r1' },
          { id: 7, path: '/y', expectedRemote: 'r2' },
        ]),
      ),
    ).toThrow(/duplicate.*7/);
    expect(() =>
      parseRepositoryMappings(
        JSON.stringify([
          { id: 7, path: '/x', expectedRemote: 'r1' },
          { id: 8, path: '/x', expectedRemote: 'r2' },
        ]),
      ),
    ).toThrow(/repeats/);
  });
});

describe('workspace prompt appendix', () => {
  const entries = [
    {
      repositoryId: 8,
      slug: 'lib',
      path: '/runs/run-1/8-lib',
      branch: 'IS-12-r1-8',
      revision: 'b'.repeat(40),
    },
    {
      repositoryId: 7,
      slug: 'app',
      path: '/runs/run-1/7-app',
      branch: 'IS-12-r1-7',
      revision: 'a'.repeat(40),
    },
  ];

  it('renders deterministically in repository-id order regardless of input order', () => {
    const forward = buildWorkspaceAppendix(entries);
    const reversed = buildWorkspaceAppendix([...entries].reverse());
    expect(forward).toBe(reversed);
    expect(forward.indexOf('repository 7')).toBeLessThan(forward.indexOf('repository 8'));
    expect(forward).toContain('/runs/run-1/7-app');
    expect(forward).toContain(`revision ${'a'.repeat(40)}`);
  });

  it('leaves the server prompt byte-identical as the prefix', () => {
    const serverPrompt = 'SERVER PROMPT\nwith server lines';
    const combined = withWorkspaceAppendix(serverPrompt, entries);
    expect(combined.startsWith(`${serverPrompt}\n\n## Local workspaces`)).toBe(true);
  });

  it('renders an explicit no-repositories appendix for repo-less work', () => {
    expect(buildWorkspaceAppendix([])).toContain('no repositories');
    expect(withWorkspaceAppendix('PROMPT', [])).toContain('no repositories');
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

  it('askQuestion calls the ask_question tool with snake_case arguments', async () => {
    const { fetchFn, requests } = fakeFetch((body) =>
      toolResultResponse({ id: 7, status: 'open', questionMd: 'Which?' }, body.id),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    const question = await client.askQuestion('IS-1', {
      questionMd: 'Runner cannot start: folder missing.',
      recommendedDefaultMd: 'Recheck after fixing folder_hint.',
    });
    expect(question).toMatchObject({ id: 7, status: 'open' });
    expect(requests[0]!.body.params).toEqual({
      name: 'ask_question',
      arguments: {
        issue_key: 'IS-1',
        question_md: 'Runner cannot start: folder missing.',
        recommended_default_md: 'Recheck after fixing folder_hint.',
      },
    });
  });

  it('updateIssue sends if_claimed_at only when a conditional stamp is supplied', async () => {
    const { fetchFn, requests } = fakeFetch((body) => toolResultResponse({ key: 'IS-1' }, body.id));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await client.updateIssue('IS-1', {
      status: 'todo',
      ifClaimedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(requests[0]!.body.params).toEqual({
      name: 'update_issue',
      arguments: {
        issue_key: 'IS-1',
        status: 'todo',
        if_claimed_at: '2026-01-01T00:00:00.000Z',
      },
    });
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

  it('legacy polling skips managed-family issues by explicit project mode (4C)', async () => {
    const fake = new FakeTaskboard();
    const managed = seedIssue(fake, { key: 'IS-1', executionMode: 'managed' });
    const paused = seedIssue(fake, { key: 'IS-2', executionMode: 'paused' });
    const legacy = seedIssue(fake, { key: 'IS-3', executionMode: 'legacy' });
    const spawner = new FakeSpawner();
    spawner.handler = async () => okOutcome();
    const runner = makeRunner(fake, spawner);

    const summary = await runner.pollOnce();

    expect(summary.skippedManaged).toBe(2);
    expect(summary.claimed).toBe(1);
    expect(spawner.calls.map((c) => c.issueKey)).toEqual(['IS-3']);
    expect(managed.status).toBe('todo');
    expect(paused.status).toBe('todo');
    expect(legacy.status).toBe('in_progress');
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

  it('never spawns for an open structured question or ordinary comments; the answer (via todo + claim) spawns once', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    await fake.askQuestion('IS-1', {
      questionMd: 'Which output format?',
      options: ['OUTPUT_CSV_ONLY'],
      recommendedDefaultMd: 'OUTPUT_CSV_ONLY',
    });
    expect(issue.status).toBe('blocked');
    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);

    // Open question: the runner does not even look at blocked issues.
    let summary = await runner.pollOnce();
    expect(summary.spawned).toBe(0);
    expect(fake.getIssueCalls).toBe(0);

    // Ordinary comment ("please wait") is never a resume signal, even
    // for a fresh runner instance (restart-safe because there is no
    // in-memory watcher pretending to adopt it).
    fake.addUserComment('IS-1', 'please wait');
    const restarted = makeRunner(fake, spawner);
    summary = await restarted.pollOnce();
    expect(summary.spawned).toBe(0);
    expect(spawner.calls).toHaveLength(0);
    expect(fake.getIssueCalls).toBe(0);

    // The structured answer returns the issue to todo server-side; the
    // runner then claims it atomically and the answer is in the prompt.
    fake.answerQuestion('IS-1', 'OUTPUT_CSV_ONLY');
    expect(issue.status).toBe('todo');
    summary = await restarted.pollOnce();
    expect(summary.claimed).toBe(1);
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.prompt).toContain('OUTPUT_CSV_ONLY');
    expect(issue.status).toBe('in_progress');

    // No respawn on unchanged work.
    summary = await restarted.pollOnce();
    expect(spawner.calls).toHaveLength(1);
    // The runner never patch-resumes: no update_issue call happened at all.
    expect(fake.updateCalls).toHaveLength(0);
  });

  it('old free-form blocked issues need an explicit move to todo (comments and post-block questions do not resume)', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake, { status: 'blocked' });
    fake.addAgentComment('IS-1', 'Question: go ahead?');
    fake.addUserComment('IS-1', 'Yes, proceed.');
    // A structured question asked *after* the free-form block did not
    // move the issue to blocked, so answering it must not return the
    // issue to todo either.
    await fake.askQuestion('IS-1', { questionMd: 'Which format?' });
    fake.answerQuestion('IS-1', 'CSV');
    expect(issue.status).toBe('blocked');

    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);
    let summary = await runner.pollOnce();
    expect(summary.spawned).toBe(0);
    expect(fake.getIssueCalls).toBe(0);

    // Explicit operator move to todo is the recovery path.
    await fake.updateIssue('IS-1', { status: 'todo' });
    summary = await runner.pollOnce();
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(1);
  });

  it('makes no detail call for 20 idle blocked issues', async () => {
    const fake = new FakeTaskboard();
    for (let n = 1; n <= 20; n++) {
      seedIssue(fake, { key: `IS-${n}`, status: 'blocked' });
    }
    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);
    const summary = await runner.pollOnce();
    expect(summary.spawned).toBe(0);
    expect(fake.getIssueCalls).toBe(0);
  });

  it('sorts the todo queue by priority (urgent first) then ascending id', async () => {
    const fake = new FakeTaskboard();
    seedIssue(fake, { key: 'IS-1', priority: 'none' });
    seedIssue(fake, { key: 'IS-2', priority: 'urgent' });
    seedIssue(fake, { key: 'IS-3', priority: 'high' });
    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);

    await runner.pollOnce();
    expect(spawner.calls[0]!.issueKey).toBe('IS-2');
    await runner.pollOnce();
    expect(spawner.calls[1]!.issueKey).toBe('IS-3');
    await runner.pollOnce();
    expect(spawner.calls[2]!.issueKey).toBe('IS-1');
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

    // Explicit operator reset to todo clears the local capped entry.
    spawner.handler = () => okOutcome();
    await fake.updateIssue('IS-1', { status: 'todo' });
    summary = await runner.pollOnce();
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(3);
    expect(runner.retryCount('IS-1')).toBe(0);
  });

  it('releases a failed run with exactly one conditional update carrying the claim stamp', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    const spawner = new FakeSpawner();
    spawner.handler = () => crashOutcome();
    const runner = makeRunner(fake, spawner);

    await runner.pollOnce();
    expect(issue.status).toBe('todo');
    expect(fake.updateCalls).toHaveLength(1);
    expect(fake.updateCalls[0]!.patch.status).toBe('todo');
    expect(typeof fake.updateCalls[0]!.patch.ifClaimedAt).toBe('string');
  });

  it('leaves a cancelled claim alone (no unconditional requeue) and asks for owner review', async () => {
    const fake = new FakeTaskboard();
    const issue = seedIssue(fake);
    const spawner = new FakeSpawner();
    spawner.handler = () => {
      // Owner cancels while the agent runs; the crash must not requeue it.
      issue.status = 'cancelled';
      return crashOutcome();
    };
    const logger = collectingLogger();
    const runner = makeRunner(fake, spawner, { logger });

    const summary = await runner.pollOnce();
    expect(summary.failed).toBe(1);
    expect(issue.status).toBe('cancelled');
    // One conditional attempt only — never a fallback unconditional PATCH.
    expect(fake.updateCalls).toHaveLength(1);
    expect(typeof fake.updateCalls[0]!.patch.ifClaimedAt).toBe('string');
    expect(logger.lines.join('\n').toLowerCase()).toContain('owner review');
  });

  it('leaves the issue alone when the claim stamp is missing or conditional_release is unsupported', async () => {
    // Missing stamp: outcome uncertain, so no release call at all.
    const fakeA = new FakeTaskboard();
    fakeA.claimStampMissing = true;
    const issueA = seedIssue(fakeA);
    const spawnerA = new FakeSpawner();
    spawnerA.handler = () => crashOutcome();
    const loggerA = collectingLogger();
    await makeRunner(fakeA, spawnerA, { logger: loggerA }).pollOnce();
    expect(issueA.status).toBe('in_progress');
    expect(fakeA.updateCalls).toHaveLength(0);
    expect(loggerA.lines.join('\n').toLowerCase()).toContain('owner review');

    // Server without conditional_release: spawn may happen, auto-retry may not.
    const fakeB = new FakeTaskboard();
    fakeB.capabilities = capablePayload({ features: ['server_prompt', 'structured_questions'] });
    const issueB = seedIssue(fakeB);
    const spawnerB = new FakeSpawner();
    spawnerB.handler = () => crashOutcome();
    const loggerB = collectingLogger();
    const summaryB = await makeRunner(fakeB, spawnerB, { logger: loggerB }).pollOnce();
    expect(summaryB.spawned).toBe(1);
    expect(issueB.status).toBe('in_progress');
    expect(fakeB.updateCalls).toHaveLength(0);
    expect(loggerB.lines.join('\n').toLowerCase()).toContain('conditional');
  });

  it('does not spawn when an open question appears after the claim (post-automation re-read)', async () => {
    const fake = new FakeTaskboard();
    fake.openQuestionAfterClaim = true;
    seedIssue(fake);
    const spawner = new FakeSpawner();
    const runner = makeRunner(fake, spawner);

    const summary = await runner.pollOnce();
    expect(summary.claimed).toBe(1);
    expect(summary.spawned).toBe(0);
    expect(spawner.calls).toHaveLength(0);
    expect(runner.retryCount('IS-1')).toBe(0);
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

  it('asks a structured folder question (without consuming retries) when the repository folder is missing, then spawns after the answer', async () => {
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
    // No magic `Question:` comment: a structured question is recorded instead.
    expect(issue.comments).toHaveLength(0);
    const question = issue.questions.find((q) => q.status === 'open');
    expect(question?.questionMd).toContain('/missing/app');
    expect(question?.recommendedDefaultMd).toContain('Recheck');
    expect(runner.retryCount('IS-1')).toBe(0);

    // Not re-spawned (or re-asked) while merely blocked.
    summary = await runner.pollOnce();
    expect(spawner.calls).toHaveLength(0);
    expect(issue.questions).toHaveLength(1);

    // Human fixes the folder and answers the structured question.
    // The answer itself returns the issue to todo (it blocked the issue).
    existing.add('/missing/app');
    fake.answerQuestion('IS-1', 'Folder created, please retry.');
    summary = await runner.pollOnce();
    expect(summary.spawned).toBe(1);
    expect(spawner.calls).toHaveLength(1);
    expect(spawner.calls[0]!.cwd).toBe('/missing/app');
  });

  it('reports an unresolved folder block (no requeue) when the structured question write fails', async () => {
    const fake = new FakeTaskboard();
    fake.askQuestionFails = true;
    const issue = seedIssue(fake, { repositories: [repoWithHint('/missing/app')] });
    const spawner = new FakeSpawner();
    const existing = new Set<string>();
    const logger = collectingLogger();
    const runner = makeRunner(fake, spawner, { existingPaths: existing, logger });

    const summary = await runner.pollOnce();
    expect(summary.folderBlocked).toBe(1);
    expect(summary.spawned).toBe(0);
    // Never unconditionally requeued: still claimed, no update call.
    expect(issue.status).toBe('in_progress');
    expect(fake.updateCalls).toHaveLength(0);
    expect(runner.retryCount('IS-1')).toBe(0);
    expect(logger.lines.join('\n').toLowerCase()).toContain('unresolved');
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
