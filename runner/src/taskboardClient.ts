import type { CamelSubmission, CamelUsage } from './outcome.js';
import { isSafeIssueKey, isSafeWorkBranch } from './workspace.js';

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
 */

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

export class TaskboardToolError extends Error {
  readonly code = 'TOOL_ERROR';
  /** Machine-readable managed error code from result `_meta.errorCode`, when present. */
  readonly errorCode?: string;
  /** True when the failure may be a lost acknowledgement (safe to replay the same requestId). */
  readonly transient?: boolean;

  constructor(message: string, opts: { errorCode?: string; transient?: boolean } = {}) {
    super(message);
    this.name = 'TaskboardToolError';
    this.errorCode = opts.errorCode;
    this.transient = opts.transient;
  }
}

export class TaskboardHttpError extends Error {
  readonly code = 'HTTP_ERROR';

  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'TaskboardHttpError';
  }
}

export function retryAfterMsFromHeader(
  header: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return undefined;
    return seconds * 1000;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - nowMs);
}

/** Reads a machine-readable managed error code off any thrown value. */
export function managedErrorCodeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const carrier = err as { errorCode?: unknown; code?: unknown };
  if (typeof carrier.errorCode === 'string' && carrier.errorCode !== '') return carrier.errorCode;
  if (typeof carrier.code === 'string' && carrier.code !== '') return carrier.code;
  return undefined;
}

// ---------------------------------------------------------------------------
// Managed work operations (3A surface, consumed by the 3C supervisor).
// Snake_case on the wire, camelCase payloads here. `submit_work` joined
// with 4A: the supervisor's default submit adapter is this HTTP method
// (an injected adapter may still override it in tests). The runner never
// imports `src/server`/`src/shared` — shapes are validated by hand; the
// submission payload mirrors the outcome module's camelCase shape.
// ---------------------------------------------------------------------------

export type { CamelSubmission, CamelUsage } from './outcome.js';

/** Snake-case wire form of optional observed usage (6B). */
function usageToWire(usage: CamelUsage | undefined): Record<string, unknown> | undefined {
  if (usage === undefined) return undefined;
  return {
    ...(usage.provider !== undefined ? { provider: usage.provider } : {}),
    ...(usage.model !== undefined ? { model: usage.model } : {}),
    ...(usage.inputTokens !== undefined ? { input_tokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { output_tokens: usage.outputTokens } : {}),
    ...(usage.promptBytes !== undefined ? { prompt_bytes: usage.promptBytes } : {}),
    ...(usage.durationMs !== undefined ? { duration_ms: usage.durationMs } : {}),
    ...(usage.costMicros !== undefined ? { cost_micros: usage.costMicros } : {}),
    ...(usage.currency !== undefined ? { currency: usage.currency } : {}),
    ...(usage.measurementSource !== undefined
      ? { measurement_source: usage.measurementSource }
      : {}),
  };
}

export interface ManagedSubmitPayload {
  deliveryId: number;
  issueStatus: string;
}

export interface ManagedWorkRepositoryPayload {
  id: number;
  slug: string;
  defaultBranch: string;
  baseSha: string | null;
}

export interface ManagedQaTarget {
  sourceIssueKey: string;
  mergeCommitShas: Array<{ repositoryId: number; sha: string }>;
  healthUrl: string;
  appUrl: string;
  deployTimeoutMs: number;
  /** Absent on orders written before TB-96; those behave as `full`. */
  level?: 'deploy_check' | 'full';
}

export interface ManagedWorkPayload {
  runId: number;
  orderId: number;
  issueKey: string;
  attempt: number;
  /** Order kind when the server sends it (7C); `review` runs provision read-only. */
  kind?: string;
  expiresAt: string;
  scopeVersion: number;
  contextVersion: number;
  prompt: string;
  repositories: ManagedWorkRepositoryPayload[];
  /**
   * Strict model profile required by the approved snapshot (7A):
   * the single resolved profile this run must use, or null/absent
   * when the order carries no policy. The supervisor verifies its
   * locally configured profile against it before spawn.
   */
  requiredModelProfileId?: string | null;
  /**
   * Full required identity tuple (7A review C1): profile id, provider,
   * exact model, reasoning. The supervisor verifies its local
   * configured tuple equals this field-by-field before spawn.
   */
  requiredModelProfile?: {
    profileId: string;
    provider: string;
    model: string;
    reasoningEffort?: string;
    pricingSupported?: boolean;
  } | null;
  /** Approved cycle limits (7A), when the snapshot carries them. */
  cycleLimits?: {
    maxWallTimeMs?: number;
    maxCostMicros?: number;
    currency?: string;
    pricingSupported?: boolean;
  } | null;
  /** Owning project slug, when the server sends it (factory workspace layout). */
  projectSlug?: string;
  /**
   * Stable per-issue branch for implement/research work; null for
   * read-only review and refine orders. Absent on older servers.
   */
  workBranch?: string | null;
  /**
   * Key of the issue under review (review orders only). The review
   * checkout lives inside that issue's workspace tree. Absent on older
   * servers.
   */
  sourceIssueKey?: string | null;
  /**
   * Deployed-app target of a `qa` order: the runner waits until `healthUrl`
   * reports one of the merge commits, then QA tests `appUrl`. Absent on
   * older servers and on every other kind.
   */
  qaTarget?: ManagedQaTarget | null;
  /** Agent factory role at acquisition, when the server sends it. */
  factoryRole?: 'implementer' | 'reviewer' | 'qa' | null;
  /** Snapshotted skill index for this run's role, when the server sends it. */
  skillIndex?: {
    role: 'refine' | 'implementer' | 'fix' | 'reviewer' | 'qa';
    alwaysOnRulePath: string | null;
    skillIds: string[];
    pinSha: string | null;
  } | null;
  /**
   * Known-good commit references from earlier deliveries (5B), carried
   * only by the full `get_work_context` response — acquisition work
   * omits the field. Data for 3B resume provisioning (5C), never
   * shell text to execute.
   */
  knownGoodCommits?: Array<{
    repositoryId: number | null;
    commitSha: string;
    source: string;
  }>;
  /** Issue and parent file metadata when the server advertises issue_attachments. */
  attachments?: Array<{
    id: number;
    name: string;
    type: string;
    size: number;
    issueKey: string;
  }>;
}

export interface ManagedFollowupPayload {
  issueId: number;
  key: string;
  title: string;
  status: string;
  projectId: number;
  sourceIssueId: number;
  sourceKey: string;
  linkId: number;
  repositoryIds: number[];
  outcome?: 'created' | 'merged';
}

export interface ManagedAcquisitionPayload {
  work: ManagedWorkPayload | null;
  retryAfterMs: number;
}

export type ManagedReleaseReason =
  | 'voluntary'
  | 'invalid_result'
  | 'workspace_uncertain'
  | 'deploy_not_observed'
  | 'usage_limit'
  | 'crash'
  | 'timeout';

export interface ManagedAskQuestionInput {
  questionMd: string;
  options?: string[];
  recommendedDefaultMd?: string | null;
  handoffMd: string;
  usage?: CamelUsage;
}

export type RunnerPauseReason = 'usage_cap' | 'account_limit';

/** The managed surface the 3C supervisor depends on. Tests inject fakes. */
export interface ManagedTaskboardClient {
  listTools(): Promise<string[]>;
  getCapabilities(): Promise<CapabilitiesPayload>;
  claimNextIssue(input: {
    agentId: number;
    projectKey?: string;
    requestId: string;
  }): Promise<ManagedAcquisitionPayload>;
  /**
   * Wake hint (7D), optional: older servers and test fakes may not
   * implement it, and the supervisor falls back to periodic polling
   * whenever the capability is absent. Returns only the revision map
   * plus `changed` — never work or ownership.
   */
  waitForWork?(input: {
    agentId: number;
    projectKey?: string;
    afterRevision: Record<string, number>;
    timeoutMs: number;
  }): Promise<{ revision: Record<string, number>; changed: boolean }>;
  /** Optional for the same reason as `waitForWork`. */
  reportRunnerPause?(input: { reason: RunnerPauseReason; until: string }): Promise<void>;
  getWorkContext(runId: number): Promise<ManagedWorkPayload>;
  heartbeatRun(
    runId: number,
    requestId: string,
  ): Promise<{ expiresAt: string; contextVersion: number }>;
  reportProgress(
    runId: number,
    requestId: string,
    summary: string,
  ): Promise<{ contextVersion: number }>;
  releaseWork(
    runId: number,
    requestId: string,
    reason: ManagedReleaseReason,
    retryable: boolean,
    usage?: CamelUsage,
  ): Promise<{ orderState: string }>;
  askRunQuestion(
    runId: number,
    requestId: string,
    input: ManagedAskQuestionInput,
  ): Promise<QuestionPayload>;
  submitWork(
    runId: number,
    requestId: string,
    submission: CamelSubmission,
    usage?: CamelUsage,
  ): Promise<ManagedSubmitPayload>;
  createFollowup(input: {
    runId: number;
    requestId: string;
    title: string;
    descriptionMd?: string;
    repositoryIds?: number[];
  }): Promise<ManagedFollowupPayload>;
  /**
   * Raw attachment bytes from `GET /mcp/attachments/:id`. Optional so
   * older test fakes keep compiling; the supervisor skips download when
   * the method or the `issue_attachments` feature is absent.
   */
  downloadAttachment?(id: number): Promise<Buffer | 'missing'>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function validWorkPayload(value: unknown, tool: string): ManagedWorkPayload {
  const bad = (detail: string): TaskboardToolError =>
    new TaskboardToolError(`Malformed ${tool} response: ${detail}`);
  if (!isRecord(value)) throw bad('work is not an object');
  const repos = value.repositories;
  if (!Array.isArray(repos)) throw bad('repositories must be an array');
  for (const repo of repos) {
    if (
      !isRecord(repo) ||
      typeof repo.id !== 'number' ||
      !Number.isInteger(repo.id) ||
      repo.id < 1 ||
      typeof repo.slug !== 'string' ||
      repo.slug.trim() === '' ||
      typeof repo.defaultBranch !== 'string' ||
      !(repo.baseSha === null || typeof repo.baseSha === 'string')
    ) {
      throw bad('repository entries are malformed');
    }
  }
  if (value.knownGoodCommits !== undefined) {
    if (!Array.isArray(value.knownGoodCommits)) throw bad('knownGoodCommits must be an array');
    for (const commit of value.knownGoodCommits) {
      if (
        !isRecord(commit) ||
        !(commit.repositoryId === null ||
          (typeof commit.repositoryId === 'number' &&
            Number.isInteger(commit.repositoryId) &&
            commit.repositoryId >= 1)) ||
        typeof commit.commitSha !== 'string' ||
        commit.commitSha.trim() === '' ||
        typeof commit.source !== 'string'
      ) {
        throw bad('knownGoodCommits entries are malformed');
      }
    }
  }
  if (
    typeof value.runId !== 'number' ||
    !Number.isInteger(value.runId) ||
    value.runId < 1 ||
    typeof value.orderId !== 'number' ||
    !Number.isInteger(value.orderId) ||
    value.orderId < 1 ||
    typeof value.issueKey !== 'string' ||
    value.issueKey.trim() === '' ||
    typeof value.attempt !== 'number' ||
    !Number.isInteger(value.attempt) ||
    value.attempt < 1 ||
    typeof value.expiresAt !== 'string' ||
    Number.isNaN(Date.parse(value.expiresAt)) ||
    typeof value.scopeVersion !== 'number' ||
    typeof value.contextVersion !== 'number' ||
    typeof value.prompt !== 'string' ||
    value.prompt.trim() === ''
  ) {
    throw bad('work fields are malformed');
  }
  // Strict profile fields (7A) are optional for older servers, but a
  // present malformed value must never be read as "no requirement".
  if (
    value.requiredModelProfileId !== undefined &&
    value.requiredModelProfileId !== null &&
    (typeof value.requiredModelProfileId !== 'string' ||
      value.requiredModelProfileId.trim() === '')
  ) {
    throw bad('requiredModelProfileId is malformed');
  }
  if (value.requiredModelProfile !== undefined && value.requiredModelProfile !== null) {
    if (!isRecord(value.requiredModelProfile)) {
      throw bad('requiredModelProfile is malformed');
    }
    const tuple = value.requiredModelProfile;
    if (
      typeof tuple.profileId !== 'string' ||
      tuple.profileId.trim() === '' ||
      typeof tuple.provider !== 'string' ||
      tuple.provider.trim() === '' ||
      typeof tuple.model !== 'string' ||
      tuple.model.trim() === '' ||
      (tuple.reasoningEffort !== undefined && typeof tuple.reasoningEffort !== 'string')
    ) {
      throw bad('requiredModelProfile tuple fields are malformed');
    }
  }
  if (
    value.kind !== undefined &&
    (typeof value.kind !== 'string' ||
      !['implement', 'research', 'refine', 'review', 'qa'].includes(value.kind))
  ) {
    throw bad('kind is malformed');
  }
  if (value.cycleLimits !== undefined && value.cycleLimits !== null) {
    if (!isRecord(value.cycleLimits)) throw bad('cycleLimits is malformed');
    const limits = value.cycleLimits;
    if (
      limits.maxWallTimeMs !== undefined &&
      (typeof limits.maxWallTimeMs !== 'number' || !(limits.maxWallTimeMs > 0))
    ) {
      throw bad('cycleLimits.maxWallTimeMs is malformed');
    }
  }
  if (
    value.projectSlug !== undefined &&
    (typeof value.projectSlug !== 'string' || value.projectSlug.trim() === '')
  ) {
    throw bad('projectSlug is malformed');
  }
  if (
    value.workBranch !== undefined &&
    value.workBranch !== null &&
    (typeof value.workBranch !== 'string' || !isSafeWorkBranch(value.workBranch))
  ) {
    throw bad('workBranch is malformed');
  }
  if (
    value.sourceIssueKey !== undefined &&
    value.sourceIssueKey !== null &&
    (typeof value.sourceIssueKey !== 'string' || !isSafeIssueKey(value.sourceIssueKey))
  ) {
    throw bad('sourceIssueKey is malformed');
  }
  if (value.qaTarget !== undefined && value.qaTarget !== null) {
    if (!isRecord(value.qaTarget)) throw bad('qaTarget is malformed');
    const target = value.qaTarget;
    if (
      typeof target.sourceIssueKey !== 'string' ||
      !isSafeIssueKey(target.sourceIssueKey) ||
      !Array.isArray(target.mergeCommitShas) ||
      target.mergeCommitShas.length === 0 ||
      target.mergeCommitShas.some(
        (entry) =>
          !isRecord(entry) ||
          typeof entry.repositoryId !== 'number' ||
          !Number.isInteger(entry.repositoryId) ||
          typeof entry.sha !== 'string' ||
          !/^[0-9a-fA-F]{7,64}$/.test(entry.sha),
      ) ||
      typeof target.healthUrl !== 'string' ||
      !isHttpUrl(target.healthUrl) ||
      typeof target.appUrl !== 'string' ||
      !isHttpUrl(target.appUrl) ||
      typeof target.deployTimeoutMs !== 'number' ||
      !Number.isInteger(target.deployTimeoutMs) ||
      target.deployTimeoutMs < 1 ||
      (target.level !== undefined &&
        target.level !== 'deploy_check' &&
        target.level !== 'full')
    ) {
      throw bad('qaTarget fields are malformed');
    }
  }
  if (
    value.factoryRole !== undefined &&
    value.factoryRole !== null &&
    (typeof value.factoryRole !== 'string' ||
      !['implementer', 'reviewer', 'qa'].includes(value.factoryRole))
  ) {
    throw bad('factoryRole is malformed');
  }
  if (value.skillIndex !== undefined && value.skillIndex !== null) {
    if (!isRecord(value.skillIndex)) throw bad('skillIndex is malformed');
    const index = value.skillIndex;
    if (
      typeof index.role !== 'string' ||
      !['refine', 'implementer', 'fix', 'reviewer', 'qa'].includes(index.role) ||
      !(index.alwaysOnRulePath === null || typeof index.alwaysOnRulePath === 'string') ||
      !Array.isArray(index.skillIds) ||
      index.skillIds.some((id) => typeof id !== 'string') ||
      !(index.pinSha === null || typeof index.pinSha === 'string')
    ) {
      throw bad('skillIndex fields are malformed');
    }
  }
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments)) throw bad('attachments must be an array');
    for (const file of value.attachments) {
      if (
        !isRecord(file) ||
        typeof file.id !== 'number' ||
        !Number.isInteger(file.id) ||
        file.id < 1 ||
        typeof file.name !== 'string' ||
        typeof file.type !== 'string' ||
        typeof file.size !== 'number' ||
        !Number.isInteger(file.size) ||
        file.size < 0 ||
        typeof file.issueKey !== 'string'
      ) {
        throw bad('attachments entries are malformed');
      }
    }
  }
  return value as unknown as ManagedWorkPayload;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: unknown;
    _meta?: { errorCode?: unknown; [key: string]: unknown };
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
  /** Per-request deadline; 0/unset disables (default). */
  requestTimeoutMs?: number;
}

export class HttpMcpClient implements ManagedTaskboardClient {
  readonly #baseUrl: string;
  readonly #endpoint: string;
  readonly #token: string;
  readonly #fetchFn: typeof fetch;
  readonly #requestTimeoutMs: number;
  #nextId = 1;

  constructor(options: HttpMcpClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#endpoint = `${this.#baseUrl}/mcp`;
    this.#token = options.token;
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 0;
  }

  async downloadAttachment(id: number): Promise<Buffer | 'missing'> {
    const res = await this.#fetchFn(`${this.#baseUrl}/mcp/attachments/${id}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${this.#token}` },
    });
    if (res.status === 404) return 'missing';
    if (!res.ok) {
      throw new TaskboardHttpError(
        res.status,
        `attachment download failed (${res.status})`,
        retryAfterMsFromHeader(res.headers.get('retry-after')),
      );
    }
    return Buffer.from(await res.arrayBuffer());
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

  async claimNextIssue(input: {
    agentId: number;
    projectKey?: string;
    requestId: string;
  }): Promise<ManagedAcquisitionPayload> {
    const args: Record<string, unknown> = {
      agent_id: input.agentId,
      request_id: input.requestId,
    };
    if (input.projectKey !== undefined) args.project_key = input.projectKey;
    const structured = await this.callTool('claim_next_issue', args);
    const retryAfterMs = structured.retryAfterMs;
    if (typeof retryAfterMs !== 'number' || !Number.isInteger(retryAfterMs) || retryAfterMs < 0) {
      throw new TaskboardToolError('Malformed claim_next_issue response: bad retryAfterMs');
    }
    if (structured.work === null) return { work: null, retryAfterMs };
    return { work: validWorkPayload(structured.work, 'claim_next_issue'), retryAfterMs };
  }

  async waitForWork(input: {
    agentId: number;
    projectKey?: string;
    afterRevision: Record<string, number>;
    timeoutMs: number;
  }): Promise<{ revision: Record<string, number>; changed: boolean }> {
    const structured = await this.callTool('wait_for_work', {
      agent_id: input.agentId,
      ...(input.projectKey !== undefined ? { project_key: input.projectKey } : {}),
      after_revision: input.afterRevision,
      timeout_ms: input.timeoutMs,
    });
    const bad = (detail: string): TaskboardToolError =>
      new TaskboardToolError(`Malformed wait_for_work response: ${detail}`);
    const revision = structured.revision;
    if (typeof revision !== 'object' || revision === null || Array.isArray(revision)) {
      throw bad('revision must be an object map');
    }
    for (const [key, value] of Object.entries(revision as Record<string, unknown>)) {
      if (!/^[1-9][0-9]*$/.test(key) || typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw bad('revision entries must be project-id keys with nonnegative integer values');
      }
    }
    if (typeof structured.changed !== 'boolean') throw bad('changed must be a boolean');
    return {
      revision: revision as Record<string, number>,
      changed: structured.changed,
    };
  }

  async reportRunnerPause(input: { reason: RunnerPauseReason; until: string }): Promise<void> {
    await this.callTool('report_runner_pause', { reason: input.reason, until: input.until });
  }

  async getWorkContext(runId: number): Promise<ManagedWorkPayload> {
    const structured = await this.callTool('get_work_context', { run_id: runId });
    return validWorkPayload(structured, 'get_work_context');
  }

  async heartbeatRun(
    runId: number,
    requestId: string,
  ): Promise<{ expiresAt: string; contextVersion: number }> {
    const structured = await this.callTool('heartbeat_run', {
      run_id: runId,
      request_id: requestId,
    });
    if (
      typeof structured.expiresAt !== 'string' ||
      Number.isNaN(Date.parse(structured.expiresAt)) ||
      typeof structured.contextVersion !== 'number' ||
      !Number.isInteger(structured.contextVersion)
    ) {
      throw new TaskboardToolError('Malformed heartbeat_run response');
    }
    return {
      expiresAt: structured.expiresAt,
      contextVersion: structured.contextVersion,
    };
  }

  async reportProgress(
    runId: number,
    requestId: string,
    summary: string,
  ): Promise<{ contextVersion: number }> {
    const structured = await this.callTool('report_progress', {
      run_id: runId,
      request_id: requestId,
      summary,
    });
    if (typeof structured.contextVersion !== 'number' || !Number.isInteger(structured.contextVersion)) {
      throw new TaskboardToolError('Malformed report_progress response');
    }
    return { contextVersion: structured.contextVersion };
  }

  async releaseWork(
    runId: number,
    requestId: string,
    reason: ManagedReleaseReason,
    retryable: boolean,
    usage?: CamelUsage,
  ): Promise<{ orderState: string }> {
    const structured = await this.callTool('release_work', {
      run_id: runId,
      request_id: requestId,
      reason,
      retryable,
      ...(usageToWire(usage) ? { usage: usageToWire(usage) } : {}),
    });
    if (typeof structured.orderState !== 'string' || structured.orderState === '') {
      throw new TaskboardToolError('Malformed release_work response');
    }
    return { orderState: structured.orderState };
  }

  async askRunQuestion(
    runId: number,
    requestId: string,
    input: ManagedAskQuestionInput,
  ): Promise<QuestionPayload> {
    const args: Record<string, unknown> = {
      run_id: runId,
      request_id: requestId,
      question_md: input.questionMd,
      handoff_md: input.handoffMd,
    };
    if (input.options !== undefined) args.options = input.options;
    if (input.recommendedDefaultMd !== undefined) {
      args.recommended_default_md = input.recommendedDefaultMd;
    }
    const structured = await this.callTool('ask_question', {
      ...args,
      ...(usageToWire(input.usage) ? { usage: usageToWire(input.usage) } : {}),
    });
    if (typeof structured.id !== 'number') {
      throw new TaskboardToolError('Malformed ask_question response: missing question id');
    }
    return structured as unknown as QuestionPayload;
  }

  async submitWork(
    runId: number,
    requestId: string,
    submission: CamelSubmission,
    usage?: CamelUsage,
  ): Promise<ManagedSubmitPayload> {
    const structured = await this.callTool('submit_work', {
      run_id: runId,
      request_id: requestId,
      ...(usageToWire(usage) ? { usage: usageToWire(usage) } : {}),
      submission: {
        summary: submission.summary,
        checks: submission.checks.map((check) => ({
          criterion_id: check.criterionId,
          result: check.result,
          evidence: check.evidence,
        })),
        artifacts: submission.artifacts.map((artifact) => ({
          role: artifact.role,
          kind: artifact.kind,
          value: artifact.value,
          ...(artifact.repositoryId !== undefined
            ? { repository_id: artifact.repositoryId }
            : {}),
          ...(artifact.headSha !== undefined ? { head_sha: artifact.headSha } : {}),
        })),
      },
    });
    if (
      typeof structured.deliveryId !== 'number' ||
      !Number.isInteger(structured.deliveryId) ||
      structured.deliveryId < 1 ||
      typeof structured.issueStatus !== 'string' ||
      structured.issueStatus === ''
    ) {
      throw new TaskboardToolError('Malformed submit_work response');
    }
    return {
      deliveryId: structured.deliveryId,
      issueStatus: structured.issueStatus,
    };
  }

  async createFollowup(input: {
    runId: number;
    requestId: string;
    title: string;
    descriptionMd?: string;
    repositoryIds?: number[];
  }): Promise<ManagedFollowupPayload> {
    const args: Record<string, unknown> = {
      run_id: input.runId,
      request_id: input.requestId,
      title: input.title,
      description_md: input.descriptionMd ?? '',
    };
    if (input.repositoryIds !== undefined) args.repository_ids = input.repositoryIds;
    const structured = await this.callTool('create_followup', args);
    if (
      typeof structured.issueId !== 'number' ||
      !Number.isInteger(structured.issueId) ||
      structured.issueId < 1 ||
      typeof structured.key !== 'string' ||
      structured.key.trim() === '' ||
      typeof structured.title !== 'string' ||
      typeof structured.status !== 'string' ||
      typeof structured.projectId !== 'number' ||
      typeof structured.sourceIssueId !== 'number' ||
      typeof structured.sourceKey !== 'string' ||
      typeof structured.linkId !== 'number' ||
      !Array.isArray(structured.repositoryIds)
    ) {
      throw new TaskboardToolError('Malformed create_followup response');
    }
    return structured as unknown as ManagedFollowupPayload;
  }

  /** One JSON-RPC round trip; returns the `result` object. */
  private async sendRpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<JsonRpcResult> {
    const id = this.#nextId++;
    // The token is only ever placed in this header — never logged, never
    // included in error messages.
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.#token}`,
    };

    const controller =
      this.#requestTimeoutMs > 0 ? new AbortController() : undefined;
    const timer = controller
      ? setTimeout(() => controller.abort(), this.#requestTimeoutMs)
      : undefined;
    timer?.unref?.();
    try {
      let res: Response;
      try {
        res = await this.#fetchFn(this.#endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          signal: controller?.signal,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        // Network/abort failures are the lost-acknowledgement case: the
        // server may have recorded the mutation, so managed callers
        // replay the same requestId rather than inventing a new one.
        throw new TaskboardToolError(
          controller?.signal.aborted
            ? `Taskboard MCP ${method} timed out`
            : `Failed to reach Taskboard MCP at ${this.#endpoint}: ${detail}`,
          { transient: true },
        );
      }

      if (res.status === 401 || res.status === 403) {
        throw new TaskboardHttpError(
          res.status,
          'Taskboard rejected the runner API token (unauthorized). Check RUNNER_API_TOKEN.',
        );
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
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await this.sendRpc('tools/call', { name, arguments: args });
    const textContent = result.content?.[0]?.text ?? '';
    if (result.isError === true) {
      // Service `ApiError`s surface this way over MCP.
      const errorCode =
        typeof result._meta?.errorCode === 'string' && result._meta.errorCode !== ''
          ? result._meta.errorCode
          : undefined;
      throw new TaskboardToolError(textContent || `Taskboard MCP ${name} failed`, {
        errorCode,
      });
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
