/**
 * Minimal Taskboard MCP client used by the runner.
 *
 * The runner talks to Taskboard only through the token-authenticated MCP
 * endpoint (`POST /mcp`, `Authorization: Bearer tb_…`). REST `/api/v1`
 * mutations require a browser session + CSRF token, so they are not a
 * usable control-plane surface for a headless polling process.
 *
 * The server is stateless Streamable HTTP (a fresh MCP server per
 * request, no session ids), so each tool call is an independent JSON-RPC
 * request — there is no `initialize` handshake or session to maintain.
 * This mirrors the proven call shape in `tests/integration/mcpTransport.test.ts`.
 *
 * Claim conflicts arrive as tool results, not HTTP status codes: the HTTP
 * exchange succeeds (200) with `result.isError: true` and the service
 * message ("Issue X cannot be claimed from status …"). The client maps
 * that (and a defensive HTTP 409) to {@link ClaimConflictError} so the
 * runner can skip a lost race without spawning an agent.
 */

export interface CommentPayload {
  id: number;
  authorKind: string;
  bodyMd: string;
  createdAt: string;
}

export interface ContextRepositoryPayload {
  id: number;
  slug: string;
  name: string;
  githubFullName: string | null;
  folderHint: string | null;
  defaultBranch: string;
}

export interface CapabilitiesPayload {
  protocolVersion: number;
  features: string[];
  tools: string[];
}

export interface QuestionPayload {
  id: number;
  issueId?: number;
  questionMd: string;
  options?: string[];
  recommendedDefaultMd?: string | null;
  answerMd?: string | null;
  answeredByKind?: string | null;
  answeredAt?: string | null;
  status?: string;
  [key: string]: unknown;
}

export interface IssueContextPayload {
  issue: {
    key: string;
    title: string;
    descriptionMd: string;
    acceptanceCriteriaMd: string | null;
    status: string;
    priority: string;
  };
  repositories: ContextRepositoryPayload[];
  pullRequests: Array<{ state: string; url: string; branch: string | null }>;
  /** Open structured question, if any — the runner must not spawn while set. */
  pendingQuestion?: QuestionPayload | null;
  lastAnsweredQuestion?: QuestionPayload | null;
  recentComments: CommentPayload[];
  instruction: string;
  /**
   * The server-rendered handoff prompt (wire contract v1, required). The
   * runner spawns agents with this string verbatim — it never re-renders
   * a local copy. A server that omits it is too old for this runner.
   */
  prompt: string;
}

export interface IssueSummaryPayload {
  id?: number;
  key: string;
  title: string;
  status: string;
  assigneeKind?: string;
  priority?: string;
  claimedAt?: string | null;
  heartbeatAt?: string | null;
  [key: string]: unknown;
}

export type TimelineItemPayload =
  | { kind: 'comment'; comment: CommentPayload }
  | { kind: 'activity'; activity: Record<string, unknown> };

export interface IssueDetailPayload extends IssueSummaryPayload {
  timeline: TimelineItemPayload[];
}

export interface UpdateIssuePatch {
  status?: string;
  assigneeKind?: string;
  /**
   * Conditional release: send the exact `claimedAt` stamp from the claim
   * being released. The server applies the release to `todo` only when
   * the claim is unchanged; the runner never falls back to an
   * unconditional patch after a refusal.
   */
  ifClaimedAt?: string;
}

/** The surface the runner core depends on. Tests inject a fake with this shape. */
export interface TaskboardClient {
  /** `tools/list` discovery: the tool names the server actually advertises. */
  listTools(): Promise<string[]>;
  /** `get_capabilities` (wire contract v1): protocol version, features, tools. */
  getCapabilities(): Promise<CapabilitiesPayload>;
  listIssues(filter: {
    status?: string;
    assigneeKind?: string;
  }): Promise<IssueSummaryPayload[]>;
  claimIssue(issueKey: string): Promise<IssueDetailPayload>;
  getIssueContext(issueKey: string): Promise<IssueContextPayload>;
  getIssue(issueKey: string): Promise<IssueDetailPayload>;
  addComment(issueKey: string, bodyMd: string): Promise<CommentPayload>;
  askQuestion(
    issueKey: string,
    input: {
      questionMd: string;
      options?: string[];
      recommendedDefaultMd?: string | null;
    },
  ): Promise<QuestionPayload>;
  updateIssue(issueKey: string, patch: UpdateIssuePatch): Promise<IssueDetailPayload>;
}

export class ClaimConflictError extends Error {
  readonly code = 'CLAIM_CONFLICT';

  constructor(
    readonly issueKey: string,
    message: string,
  ) {
    super(message);
    this.name = 'ClaimConflictError';
  }
}

export class TaskboardToolError extends Error {
  readonly code = 'TOOL_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'TaskboardToolError';
  }
}

export class TaskboardHttpError extends Error {
  readonly code = 'HTTP_ERROR';

  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TaskboardHttpError';
  }
}

/** True for errors that mean "another runner won this issue; skip it". */
export function isClaimConflict(err: unknown): boolean {
  if (err instanceof ClaimConflictError) return true;
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'CLAIM_CONFLICT'
  );
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: unknown;
    [key: string]: unknown;
  };
  error?: { code?: number; message?: string };
}

type JsonRpcResult = NonNullable<JsonRpcMessage['result']>;

/** Parses a JSON or SSE (`data:` lines) JSON-RPC response body. */
export function parseJsonRpcBody(text: string, contentType: string, id: number): JsonRpcMessage {
  if (contentType.includes('application/json')) {
    return JSON.parse(text) as JsonRpcMessage;
  }
  const messages: JsonRpcMessage[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') continue;
    messages.push(JSON.parse(payload) as JsonRpcMessage);
  }
  const match = messages.find((m) => m.id === id) ?? messages[messages.length - 1];
  if (!match) {
    throw new TaskboardToolError(`No JSON-RPC message in MCP response body: ${text.slice(0, 200)}`);
  }
  return match;
}

export interface HttpMcpClientOptions {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
}

export class HttpMcpClient implements TaskboardClient {
  readonly #endpoint: string;
  readonly #token: string;
  readonly #fetchFn: typeof fetch;
  #nextId = 1;

  constructor(options: HttpMcpClientOptions) {
    this.#endpoint = `${options.baseUrl.replace(/\/+$/, '')}/mcp`;
    this.#token = options.token;
    this.#fetchFn = options.fetchFn ?? fetch;
  }

  async listIssues(filter: {
    status?: string;
    assigneeKind?: string;
  }): Promise<IssueSummaryPayload[]> {
    const args: Record<string, unknown> = {};
    if (filter.status !== undefined) args.status = filter.status;
    if (filter.assigneeKind !== undefined) args.assignee_kind = filter.assigneeKind;
    const structured = await this.callTool('list_issues', args);
    const issues = structured.issues;
    if (!Array.isArray(issues)) {
      throw new TaskboardToolError('Malformed list_issues response: missing issues array');
    }
    return issues as IssueSummaryPayload[];
  }

  async claimIssue(issueKey: string): Promise<IssueDetailPayload> {
    const structured = await this.callTool('claim_issue', { issue_key: issueKey }, issueKey);
    return structured as unknown as IssueDetailPayload;
  }

  async listTools(): Promise<string[]> {
    const result = await this.sendRpc('tools/list', {});
    const tools = result.tools;
    if (!Array.isArray(tools)) {
      throw new TaskboardToolError('Malformed tools/list response: missing tools array');
    }
    const names: string[] = [];
    for (const tool of tools) {
      const name = (tool as { name?: unknown } | null)?.name;
      if (typeof name !== 'string' || name === '') {
        throw new TaskboardToolError('Malformed tools/list response: tool without a name');
      }
      names.push(name);
    }
    return names;
  }

  async getCapabilities(): Promise<CapabilitiesPayload> {
    const structured = await this.callTool('get_capabilities', {});
    const { protocolVersion, features, tools } = structured;
    const malformed = (detail: string): TaskboardToolError =>
      new TaskboardToolError(`Malformed get_capabilities response: ${detail}`);
    if (protocolVersion !== 1) {
      throw malformed(
        `unsupported capabilities protocolVersion ${protocolVersion === undefined ? 'missing' : String(protocolVersion)}`,
      );
    }
    if (
      !Array.isArray(features) ||
      features.some((f) => typeof f !== 'string')
    ) {
      throw malformed('missing features array');
    }
    if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string')) {
      throw malformed('missing tools array');
    }
    return structured as unknown as CapabilitiesPayload;
  }

  async getIssueContext(issueKey: string): Promise<IssueContextPayload> {
    const structured = await this.callTool('get_issue_context', { issue_key: issueKey });
    // Wire contract v1: the server-rendered `prompt` is required. Validate
    // the actual received fields here so an old server (or a truncated
    // payload) fails loudly instead of the runner silently re-rendering a
    // divergent local prompt.
    if (typeof structured.prompt !== 'string' || structured.prompt.trim() === '') {
      throw new TaskboardToolError(
        'Malformed get_issue_context response: missing or empty prompt — the server is too old for this runner; upgrade the Taskboard server before running the runner',
      );
    }
    const repositories = structured.repositories;
    if (!Array.isArray(repositories)) {
      throw new TaskboardToolError(
        'Malformed get_issue_context response: missing repositories array',
      );
    }
    for (const repo of repositories) {
      const candidate = repo as { id?: unknown; slug?: unknown } | null;
      if (
        typeof candidate?.id !== 'number' ||
        typeof candidate?.slug !== 'string' ||
        candidate.slug.trim() === ''
      ) {
        throw new TaskboardToolError(
          'Malformed get_issue_context response: repositories entries must carry a numeric id and a non-empty slug',
        );
      }
    }
    return structured as unknown as IssueContextPayload;
  }

  async getIssue(issueKey: string): Promise<IssueDetailPayload> {
    const structured = await this.callTool('get_issue', { issue_key: issueKey });
    return structured as unknown as IssueDetailPayload;
  }

  async addComment(issueKey: string, bodyMd: string): Promise<CommentPayload> {
    const structured = await this.callTool('add_comment', {
      issue_key: issueKey,
      body_md: bodyMd,
    });
    return structured as unknown as CommentPayload;
  }

  async askQuestion(
    issueKey: string,
    input: {
      questionMd: string;
      options?: string[];
      recommendedDefaultMd?: string | null;
    },
  ): Promise<QuestionPayload> {
    const args: Record<string, unknown> = {
      issue_key: issueKey,
      question_md: input.questionMd,
    };
    if (input.options !== undefined) args.options = input.options;
    if (input.recommendedDefaultMd !== undefined) {
      args.recommended_default_md = input.recommendedDefaultMd;
    }
    const structured = await this.callTool('ask_question', args);
    return structured as unknown as QuestionPayload;
  }

  async updateIssue(
    issueKey: string,
    patch: UpdateIssuePatch,
  ): Promise<IssueDetailPayload> {
    const args: Record<string, unknown> = { issue_key: issueKey };
    if (patch.status !== undefined) args.status = patch.status;
    if (patch.assigneeKind !== undefined) args.assignee_kind = patch.assigneeKind;
    if (patch.ifClaimedAt !== undefined) args.if_claimed_at = patch.ifClaimedAt;
    const structured = await this.callTool('update_issue', args);
    return structured as unknown as IssueDetailPayload;
  }

  /** One JSON-RPC round trip; returns the `result` object. */
  private async sendRpc(
    method: string,
    params: Record<string, unknown>,
    claimKey?: string,
  ): Promise<JsonRpcResult> {
    const id = this.#nextId++;
    // The token is only ever placed in this header — never logged, never
    // included in error messages.
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.#token}`,
    };

    let res: Response;
    try {
      res = await this.#fetchFn(this.#endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new TaskboardToolError(
        `Failed to reach Taskboard MCP at ${this.#endpoint}: ${detail}`,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new TaskboardHttpError(
        res.status,
        'Taskboard rejected the runner API token (unauthorized). Check RUNNER_API_TOKEN.',
      );
    }
    if (res.status === 409 && claimKey !== undefined) {
      throw new ClaimConflictError(claimKey, `Issue ${claimKey} cannot be claimed (HTTP 409)`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new TaskboardHttpError(
        res.status,
        `Taskboard MCP ${method} failed with HTTP ${res.status}: ${body.slice(0, 300)}`,
      );
    }

    const text = await res.text();
    const message = parseJsonRpcBody(text, res.headers.get('content-type') ?? '', id);
    if (message.error) {
      throw new TaskboardToolError(
        `Taskboard MCP ${method} error ${message.error.code ?? ''}: ${message.error.message ?? 'unknown error'}`.trim(),
      );
    }
    return message.result ?? {};
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    claimKey?: string,
  ): Promise<Record<string, unknown>> {
    const result = await this.sendRpc('tools/call', { name, arguments: args }, claimKey);
    const textContent = result.content?.[0]?.text ?? '';
    if (result.isError === true) {
      // Service `ApiError`s surface this way over MCP. A claim refusal is
      // the lost-race signal the runner waits for, so map it distinctly.
      if (claimKey !== undefined && /cannot be claimed/i.test(textContent)) {
        throw new ClaimConflictError(claimKey, textContent);
      }
      throw new TaskboardToolError(textContent || `Taskboard MCP ${name} failed`);
    }
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      return result.structuredContent;
    }
    if (textContent) {
      const parsed: unknown = JSON.parse(textContent);
      if (parsed !== null && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    }
    throw new TaskboardToolError(`Malformed ${name} response: no structured content`);
  }
}
