import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { RUNNER_DEFAULTS, type RunnerConfig } from './config.js';
import {
  buildOutcomeInstructions,
  readOutcomeFile,
  type CamelFollowup,
  type CamelSubmission,
  type CamelUsage,
  type ChildOutcome,
} from './outcome.js';
import { expandHome, withSkillAppendix, withWorkspaceAppendix } from './prompt.js';
import {
  materializeSkills as defaultMaterializeSkills,
  type MaterializeSkillsInput,
  type MaterializeSkillsResult,
} from './skills.js';
import {
  AttachmentDownloadError,
  buildAttachmentAppendix,
  materializeAttachments,
  type DownloadedAttachment,
} from './attachments.js';
import { consoleLogger, type RunnerLogger } from './runner.js';
import type { AgentSpawner, SpawnOutcome } from './spawner.js';
import {
  type RunnerPauseReason,
  managedErrorCodeOf,
  type CapabilitiesPayload,
  type ManagedReleaseReason,
  type ManagedTaskboardClient,
  type ManagedWorkPayload,
} from './taskboardClient.js';
import { healthUrlReturnsOk, waitForDeploy, type DeployWaitOptions } from './deployWait.js';
import { createUsageWindow, usageFilePath, type UsageWindow } from './usageWindow.js';
import {
  createLimitCooldown,
  detectAgentLimit,
  failureHint,
  limitFilePath,
  sanitizeHint,
} from './agentLimit.js';
import {
  cleanupIssueWorkspace as defaultCleanupIssueWorkspace,
  createDeployedCommitCheck,
  prepareWorkspace as defaultPrepareWorkspace,
  isInside,
  isSafeProjectSlug,
  WorkspaceSetupError,
  type PreparedWorkspace,
  type ResumeRef,
} from './workspace.js';

export type { ManagedTaskboardClient } from './taskboardClient.js';
export type ManagedWorkItem = ManagedWorkPayload;

/**
 * Managed runner supervisor (Taskboard packet 3C; production-wired in
 * 4C behind `RUNNER_MODE=managed`).
 *
 * ONE supervisor process owns every managed attempt it claims: this
 * module is the only writer of managed run operations for spawned
 * children, children never claim/heartbeat/submit themselves, and the
 * supervisor keeps no cross-process assumptions (workspace creation
 * guards from 3B are per-process too — a second supervisor process is
 * out of scope, not silently safe). Since 4A the default submit step
 * is the real `submit_work` HTTP call on the client (an injected
 * adapter may still override it in tests, and a client with no submit
 * capability holds the run). Activation requires the server's
 * `managed_v2` feature plus the full managed tool set; an upgraded
 * runner refuses older servers instead of claiming against them.
 *
 * Per attempt: claim → start lease renewal → provision the 3B
 * workspace → revalidate the lease → spawn the child with a per-run
 * `TASKBOARD_RESULT_PATH` → map exactly one outcome (ask / submit /
 * release) → clean the workspace per 3B rules. Lost
 * acknowledgements replay the same operation `requestId` only; a
 * definite refusal or an uncertain outcome never falls through to a
 * contradictory failure action, and a lost lease is never released.
 */

export type ManagedSubmitFn = (input: {
  runId: number;
  requestId: string;
  submission: CamelSubmission;
  /** Optional self-reported (unverified) usage from the child outcome (6B). */
  usage?: CamelUsage;
}) => Promise<unknown>;

export interface ManagedRunnerDeps {
  client: ManagedTaskboardClient;
  spawner: AgentSpawner;
  config: RunnerConfig;
  logger?: RunnerLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  random?: () => number;
  uuid?: () => string;
  /** Source environment for child allowlisting; defaults to process env. */
  childEnv?: Record<string, string | undefined>;
  agentId?: number;
  projectKey?: string;
  requestTimeoutMs?: number;
  /** Root for per-run outcome dirs; defaults to config / managed root. */
  outcomeRoot?: string;
  homeDir?: string;
  cwd?: string;
  prepareWorkspace?: typeof defaultPrepareWorkspace;
  /** Removes the finished issue's workspace after a QA submission (tests inject). */
  cleanupIssueWorkspace?: typeof defaultCleanupIssueWorkspace;
  /** Health-URL fetch for the QA deploy wait (tests inject; default global fetch). */
  fetchFn?: DeployWaitOptions['fetchFn'];
  materializeSkills?: (input: MaterializeSkillsInput) => Promise<MaterializeSkillsResult>;
  /**
   * Optional submit-adapter override (tests). Absent = the client's real
   * `submitWork` HTTP call; a client without one holds the run.
   */
  submitWork?: ManagedSubmitFn;
}

export interface ManagedPollSummary {
  claimed: number;
  spawned: number;
  submitted: number;
  questioned: number;
  released: number;
  invalidResult: number;
  failed: number;
  setupBlocked: number;
  /** Strict model-profile mismatch held before spawn (7A). */
  policyBlocked: number;
  lostLease: number;
  duplicateRejected: number;
  uncertain: number;
  errors: number;
  retainedWorkspacePaths: string[];
  /** Follow-ups captured for this cycle's runs (5C). */
  followupsCreated: number;
  /**
   * Titles of follow-up suggestions that were NOT captured (lease
   * lost, capability missing, or refused/uncertain creation) — shown
   * in the summary and log for human recovery instead of silently
   * discarded with the terminal outcome.
   */
  unsubmittedFollowups: string[];
  /** True when the usage cap or an account limit cool-down stopped claiming at the end of this cycle. */
  usagePaused: boolean;
  /** Run starts inside the usage window, or null when no cap is configured. */
  usageStarts: number | null;
  usageMaxRuns: number | null;
}

export interface ManagedRunner {
  /** `--once` semantics: fill up to initial capacity, drain, exit. */
  pollOnce(): Promise<ManagedPollSummary>;
  /** Poll/refill until `stop()`; drains accepted runs before returning. */
  run(): Promise<void>;
  stop(): void;
  inFlightRunIds(): number[];
}

const REQUIRED_MANAGED_TOOLS = [
  'get_capabilities',
  'claim_next_issue',
  'get_work_context',
  'heartbeat_run',
  'report_progress',
  'release_work',
  'ask_question',
  'submit_work',
] as const;

const DEFINITE_ERROR_CODES = new Set([
  'NOT_ELIGIBLE',
  'STALE_RUN',
  'NOT_OWNER',
  'CAPACITY',
  'SCOPE_CHANGED',
  'REQUEST_MISMATCH',
  'UNSUPPORTED_PROTOCOL',
  'INVALID_RESULT',
]);

const MAX_TRANSPORT_ATTEMPTS = 3;
const HEARTBEAT_RETRY_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 180_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const ATTACHMENT_DOWNLOAD_RETRY_BASE_MS = 250;
/** Cap matches the `/mcp` 60-second window so a Retry-After cannot stall a run indefinitely. */
export const ATTACHMENT_DOWNLOAD_RETRY_AFTER_CAP_MS = 60_000;

type TimerHandle = unknown;

interface EntryResult {
  spawned: number;
  submitted: number;
  questioned: number;
  released: number;
  invalidResult: number;
  failed: number;
  setupBlocked: number;
  policyBlocked: number;
  lostLease: number;
  uncertain: number;
  errors: number;
  retainedWorkspacePaths: string[];
  followupsCreated: number;
  unsubmittedFollowups: string[];
}

function emptyEntry(): EntryResult {
  return {
    spawned: 0,
    submitted: 0,
    questioned: 0,
    released: 0,
    invalidResult: 0,
    failed: 0,
    setupBlocked: 0,
    policyBlocked: 0,
    lostLease: 0,
    uncertain: 0,
    errors: 0,
    retainedWorkspacePaths: [],
    followupsCreated: 0,
    unsubmittedFollowups: [],
  };
}

function emptySummary(): ManagedPollSummary {
  return {
    claimed: 0,
    duplicateRejected: 0,
    ...emptyEntry(),
    usagePaused: false,
    usageStarts: null,
    usageMaxRuns: null,
  };
}

/**
 * Maps server known-good commit references (5B `get_work_context`)
 * into 3B resume refs (5C): the newest reference per in-scope
 * repository wins (the server orders newest delivery first), refs
 * without a repository or outside the claimed scope are dropped,
 * and no refs at all yields `undefined` (provision from base SHA).
 */
function resumeRefsFromWork(
  ctxWork: ManagedWorkPayload,
  claimed: ManagedWorkPayload,
): ResumeRef[] | undefined {
  const commits = ctxWork.knownGoodCommits;
  if (!commits || commits.length === 0) return undefined;
  const inScope = new Set(claimed.repositories.map((r) => r.id));
  const seen = new Set<number>();
  const refs: ResumeRef[] = [];
  for (const commit of commits) {
    const repositoryId = commit?.repositoryId;
    const sha = typeof commit?.commitSha === 'string' ? commit.commitSha.trim() : '';
    if (sha === '' || repositoryId === null || repositoryId === undefined) continue;
    if (!inScope.has(repositoryId) || seen.has(repositoryId)) continue;
    seen.add(repositoryId);
    refs.push({ repositoryId, sha });
  }
  return refs.length > 0 ? refs : undefined;
}

const LEASE_LOST_CODES = new Set(['STALE_RUN', 'NOT_OWNER', 'SCOPE_CHANGED', 'NOT_ELIGIBLE']);

/** Wake-hint server cap (7D): a single wait never exceeds 15 seconds. */
export const WAIT_FOR_WORK_MAX_TIMEOUT_MS = 15_000;
/** A usage pause re-checks at least this often instead of sleeping the whole window. */
export const USAGE_PAUSE_MAX_SLEEP_MS = 5 * 60_000;
/** Headroom kept between the server-side wait and the client deadline. */
const WAIT_TRANSPORT_BUFFER_MS = 5_000;

/**
 * Effective wait timeout for one idle iteration: the 15s server cap,
 * the remaining fallback budget, and — when the transport imposes a
 * per-request deadline — that deadline minus a safety buffer. Zero
 * means the transport cannot fit a wait and the caller must poll.
 */
export function effectiveWaitTimeoutMs(remainingMs: number, requestTimeoutMs: number): number {
  let cap = Math.min(
    WAIT_FOR_WORK_MAX_TIMEOUT_MS,
    Math.max(0, Math.floor(remainingMs)),
  );
  if (requestTimeoutMs > 0) {
    cap = Math.min(cap, requestTimeoutMs - WAIT_TRANSPORT_BUFFER_MS);
  }
  return Math.max(0, Math.floor(cap));
}

function retryAfterMsOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const value = (err as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.floor(value), ATTACHMENT_DOWNLOAD_RETRY_AFTER_CAP_MS);
}

export function attachmentDownloadRetryDelayMs(err: unknown, attempt: number): number {
  return retryAfterMsOf(err) ?? ATTACHMENT_DOWNLOAD_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1);
}

/** `retryAfterMs` plus bounded jitter (< 1s), never below the server ask. */
export function boundedRetryDelay(retryAfterMs: number, random: () => number): number {
  const base =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.floor(retryAfterMs)
      : 0;
  const roll = random();
  const jitter = Math.floor((Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 0.999999) : 0) * 1000);
  return base + jitter;
}

const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'TZ',
  // Set by the sandbox image (runner/Dockerfile): where its browser is.
  'CHROME_BIN',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_SKIP_DOWNLOAD',
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
] as const;

/**
 * Managed children get a minimal allowlisted environment plus the
 * non-secret Taskboard identifiers — never the runner token or any
 * other secret that happens to be in the supervisor's environment.
 * Provider CLIs authenticate from their own on-disk config under HOME.
 */
export function buildManagedChildEnv(
  source: Record<string, string | undefined>,
  extra: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}

function isDefiniteError(err: unknown): boolean {
  const code = managedErrorCodeOf(err);
  if (code !== undefined && DEFINITE_ERROR_CODES.has(code)) return true;
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  return false;
}

function errorTag(err: unknown): string {
  const code = managedErrorCodeOf(err);
  if (code !== undefined && code !== 'TOOL_ERROR' && code !== 'HTTP_ERROR') return code;
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return `HTTP_${status}`;
  if ((err as { transient?: unknown } | null)?.transient === true) return 'TRANSIENT';
  return 'ERROR';
}

function transientError(message: string): Error {
  return Object.assign(new Error(message), { transient: true, code: 'REQUEST_TIMEOUT' });
}

function validManagedWork(work: ManagedWorkPayload): boolean {
  return (
    Number.isInteger(work?.runId) &&
    work.runId >= 1 &&
    Number.isInteger(work?.orderId) &&
    work.orderId >= 1 &&
    typeof work?.issueKey === 'string' &&
    work.issueKey.trim() !== '' &&
    typeof work?.prompt === 'string' &&
    work.prompt.trim() !== '' &&
    typeof work?.expiresAt === 'string' &&
    !Number.isNaN(Date.parse(work.expiresAt)) &&
    Array.isArray(work?.repositories) &&
    work.repositories.every(
      (r) =>
        Number.isInteger(r.id) &&
        r.id >= 1 &&
        typeof r.slug === 'string' &&
        r.slug.trim() !== '' &&
        typeof r.defaultBranch === 'string' &&
        (r.baseSha === null || typeof r.baseSha === 'string'),
    )
  );
}

/** Review, refine and QA orders are read-only and carry no work branch. */
function usesWorkBranch(kind: string | undefined): boolean {
  return kind !== 'review' && kind !== 'refine' && kind !== 'qa';
}

type DispatchResult<T> =
  | { status: 'acked'; value: T; requestId: string }
  | { status: 'definite'; error: unknown; requestId: string }
  | { status: 'uncertain'; error: unknown; requestId: string };

interface RunControl {
  runId: number;
  expiresAtMs: number;
  renewalTimer: TimerHandle | null;
  renewalStopped: boolean;
  leaseLost: boolean;
  lostReason: string | null;
  childAbort: AbortController;
  dispatchKind: string | null;
  finished: boolean;
}

export function createManagedRunner(deps: ManagedRunnerDeps): ManagedRunner {
  const { client, spawner, config } = deps;
  const logger = deps.logger ?? consoleLogger;
  const now = deps.now ?? Date.now;
  const heartbeatIntervalMs =
    config.managedHeartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const requestTimeoutMs =
    deps.requestTimeoutMs ?? config.managedRequestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const safetyMarginMs = Math.max(1000, requestTimeoutMs);
  const agentId = deps.agentId ?? config.managedAgentId;
  const projectKey = deps.projectKey ?? config.managedProjectKey;
  const prepareFn = deps.prepareWorkspace ?? defaultPrepareWorkspace;
  const cleanupIssueFn = deps.cleanupIssueWorkspace ?? defaultCleanupIssueWorkspace;
  const fetchFn: DeployWaitOptions['fetchFn'] =
    deps.fetchFn ?? ((url, init) => fetch(url, { signal: init.signal }));
  const materializeFn = deps.materializeSkills ?? defaultMaterializeSkills;
  const random = deps.random ?? Math.random;
  const uuid = deps.uuid ?? randomUUID;
  const setTimeoutFn =
    deps.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimeoutFn =
    deps.clearTimeoutFn ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((res) => {
        setTimeoutFn(res, ms);
      }));
  const childEnvSource = deps.childEnv ?? process.env;
  const cwdBase = deps.cwd ?? process.cwd();
  const outcomeRootOption =
    deps.outcomeRoot ??
    config.managedOutcomeRoot ??
    join(config.managedWorkspaceRoot ?? join(tmpdir(), 'taskboard-managed'), '.outcomes');
  const capacity = Math.max(1, config.maxConcurrent || 1);
  const stateRoot = ((): string => {
    const rootRaw = expandHome(
      config.managedWorkspaceRoot ?? join(tmpdir(), 'taskboard-managed'),
      deps.homeDir ?? homedir(),
    );
    return isAbsolute(rootRaw) ? rootRaw : resolve(cwdBase, rootRaw);
  })();
  const usage: UsageWindow | null =
    config.maxRunsPerWindow !== undefined && agentId !== undefined
      ? createUsageWindow({
          file: usageFilePath(stateRoot, agentId),
          maxRuns: config.maxRunsPerWindow,
          windowMs: config.usageWindowMs ?? RUNNER_DEFAULTS.usageWindowMs,
          now: now(),
          logger,
        })
      : null;
  const cooldown = createLimitCooldown({
    file:
      agentId !== undefined && config.managedWorkspaceRoot !== undefined
        ? limitFilePath(stateRoot, agentId)
        : null,
    now: now(),
    logger,
  });
  // Exact values to strip from anything logged about a child's output.
  const knownSecrets = [
    config.apiToken,
    ...Object.entries(childEnvSource)
      .filter(([name]) => /TOKEN|SECRET|PASSWORD|KEY/i.test(name))
      .map(([, value]) => value ?? ''),
  ].filter((value): value is string => typeof value === 'string' && value !== '');
  let usageLimitReleaseAdvertised = false;
  let pauseReportAdvertised = false;
  // The pause the server was last told about, so each one is sent once.
  let reportedPause: string | null = null;
  const usageRecorded = new Set<number>();
  let usagePauseLoggedFor: number | null = null;

  const inFlight = new Map<number, Promise<EntryResult>>();
  const seenRunIds = new Set<number>();
  let capabilityVerified = false;
  // Wake hints (7D) are optional: only advertised when the server
  // enabled wait_for_work AND this client implements it. The stored
  // revision map is monotonic per project (out-of-order hint
  // responses never rewind it); a hint itself grants nothing — the
  // claim that follows decides authoritatively.
  let waitFeatureAdvertised = false;
  let attachmentsFeatureAdvertised = false;
  const waitRevision: Record<string, number> = {};
  let stopped = false;
  let polling = false;
  let cycling = false;
  let resolveStop: (() => void) | undefined;
  let stopPromise: Promise<void> = new Promise<void>((res) => {
    resolveStop = res;
  });

  async function withRequestTimeout<T>(label: string, fn: () => Promise<T>): Promise<T> {
    if (!(requestTimeoutMs > 0)) return fn();
    let timer: TimerHandle | undefined;
    const timeout = new Promise<never>((_res, rej) => {
      timer = setTimeoutFn(() => rej(transientError(`${label} timed out`)), requestTimeoutMs);
    });
    const promise = (async () => fn())();
    // If the timeout wins, the underlying call may still settle later; its
    // result is ignored (replay safety comes from the retained requestId).
    promise.catch(() => undefined);
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== undefined) clearTimeoutFn(timer);
    }
  }

  async function verifyCapabilities(): Promise<string | null> {
    let advertised: string[];
    try {
      advertised = await withRequestTimeout('tools/list', () => client.listTools());
    } catch (err) {
      return `server capability discovery via tools/list failed (${errorTag(err)})`;
    }
    if (!advertised.includes('get_capabilities')) {
      return 'server does not advertise get_capabilities via tools/list; upgrade the Taskboard server before running this runner';
    }
    let capabilities: CapabilitiesPayload;
    try {
      capabilities = await withRequestTimeout('get_capabilities', () =>
        client.getCapabilities(),
      );
    } catch (err) {
      return `get_capabilities failed (${errorTag(err)})`;
    }
    if (capabilities.protocolVersion !== 1) {
      return `unsupported capabilities protocolVersion ${String(capabilities.protocolVersion)} (this runner speaks version 1)`;
    }
    // 4C activation: `managed_v2` is required alongside the full tool
    // set. The server advertises it only with complete managed tool
    // support, so an upgraded runner refuses an older server here
    // instead of discovering the gap mid-run.
    if (!capabilities.features.includes('managed_v2')) {
      return 'server does not advertise the managed_v2 feature; upgrade the Taskboard server before running the managed runner (deploy the server before upgraded runners)';
    }
    const missingFromList = REQUIRED_MANAGED_TOOLS.filter((t) => !advertised.includes(t));
    if (missingFromList.length > 0) {
      return `tools/list does not advertise required managed tool(s): ${missingFromList.join(', ')}`;
    }
    const missingFromCaps = REQUIRED_MANAGED_TOOLS.filter((t) => !capabilities.tools.includes(t));
    if (missingFromCaps.length > 0) {
      return `get_capabilities does not report required managed tool(s): ${missingFromCaps.join(', ')}`;
    }
    // Optional wake hints (7D): usable only when the server advertises
    // the feature AND lists the tool AND this client implements it.
    // Absence is cleanly incompatible — the supervisor keeps polling.
    waitFeatureAdvertised =
      capabilities.features.includes('wait_for_work') &&
      capabilities.tools.includes('wait_for_work') &&
      advertised.includes('wait_for_work') &&
      typeof client.waitForWork === 'function';
    usageLimitReleaseAdvertised = capabilities.features.includes('release_usage_limit');
    pauseReportAdvertised =
      capabilities.features.includes('report_runner_pause') &&
      typeof client.reportRunnerPause === 'function';
    attachmentsFeatureAdvertised = capabilities.features.includes('issue_attachments');
    capabilityVerified = true;
    return null;
  }

  function clearRenewalTimer(control: RunControl): void {
    if (control.renewalTimer !== null) {
      clearTimeoutFn(control.renewalTimer);
      control.renewalTimer = null;
    }
  }

  function stopRenewal(control: RunControl): void {
    control.renewalStopped = true;
    clearRenewalTimer(control);
  }

  function markLeaseLost(control: RunControl, reason: string): void {
    if (control.leaseLost) return;
    control.leaseLost = true;
    control.lostReason = reason;
    clearRenewalTimer(control);
    logger.warn(
      `run ${control.runId}: lease lost (${reason}); aborting child, will not release a lost lease`,
    );
    if (!control.childAbort.signal.aborted) control.childAbort.abort();
  }

  function scheduleRenewal(control: RunControl, delayOverride?: number): void {
    if (control.renewalStopped || control.leaseLost || control.finished) return;
    clearRenewalTimer(control);
    const cutoff = control.expiresAtMs - safetyMarginMs;
    const wanted = delayOverride ?? heartbeatIntervalMs;
    const delay = Math.max(0, Math.min(wanted, cutoff - now()));
    control.renewalTimer = setTimeoutFn(() => {
      control.renewalTimer = null;
      void heartbeatTick(control);
    }, delay);
  }

  async function heartbeatTick(control: RunControl): Promise<void> {
    if (control.renewalStopped || control.leaseLost || control.finished) return;
    const cutoff = control.expiresAtMs - safetyMarginMs;
    if (now() >= cutoff) {
      markLeaseLost(control, 'deadline');
      return;
    }
    // One UUID per logical heartbeat tick, retained across its retries.
    const requestId = uuid();
    for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
      if (control.renewalStopped || control.leaseLost || control.finished) return;
      try {
        const res = await withRequestTimeout('heartbeat_run', () =>
          client.heartbeatRun(control.runId, requestId),
        );
        if (control.renewalStopped || control.leaseLost || control.finished) return;
        const expires = Date.parse(res.expiresAt);
        if (!Number.isNaN(expires)) control.expiresAtMs = expires;
        scheduleRenewal(control);
        return;
      } catch (err) {
        if (isDefiniteError(err)) {
          markLeaseLost(control, errorTag(err));
          return;
        }
        if (attempt >= MAX_TRANSPORT_ATTEMPTS || now() >= control.expiresAtMs - safetyMarginMs) {
          break;
        }
      }
    }
    if (control.renewalStopped || control.leaseLost || control.finished) return;
    if (now() >= control.expiresAtMs - safetyMarginMs) {
      markLeaseLost(control, 'deadline');
      return;
    }
    scheduleRenewal(control, HEARTBEAT_RETRY_MS);
  }

  async function heartbeatNow(control: RunControl): Promise<boolean> {
    const requestId = uuid();
    for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
      try {
        const res = await withRequestTimeout('heartbeat_run', () =>
          client.heartbeatRun(control.runId, requestId),
        );
        const expires = Date.parse(res.expiresAt);
        if (!Number.isNaN(expires)) control.expiresAtMs = expires;
        return true;
      } catch (err) {
        if (isDefiniteError(err)) {
          markLeaseLost(control, errorTag(err));
          return false;
        }
        if (attempt >= MAX_TRANSPORT_ATTEMPTS) return false;
      }
    }
    return false;
  }

  async function executeRun(
    claimedWork: ManagedWorkPayload,
  ): Promise<EntryResult> {
    const entry = emptyEntry();
    const control: RunControl = {
      runId: claimedWork.runId,
      expiresAtMs: Date.parse(claimedWork.expiresAt),
      renewalTimer: null,
      renewalStopped: false,
      leaseLost: false,
      lostReason: null,
      childAbort: new AbortController(),
      dispatchKind: null,
      finished: false,
    };
    let qaSubmitted = false;
    let deployedCommit: string | null = null;
    let workspace: PreparedWorkspace | null = null;
    let outcomeDir: string | null = null;
    let resultPath: string | null = null;
    let skillDestDir: string | null = null;
    let skillRunDir: string | null = null;

    const applyDispatch = <T,>(
      result: DispatchResult<T>,
      onAcked: () => void,
    ): void => {
      if (result.status === 'acked') {
        // Renewal stops only now: after the outcome acknowledgement.
        stopRenewal(control);
        onAcked();
        return;
      }
      if (result.status === 'definite') {
        const code = errorTag(result.error);
        if (
          code === 'STALE_RUN' ||
          code === 'NOT_OWNER' ||
          code === 'SCOPE_CHANGED' ||
          code === 'NOT_ELIGIBLE'
        ) {
          control.leaseLost = true;
          control.lostReason = code;
          entry.lostLease = 1;
        } else {
          entry.errors++;
        }
        logger.error(
          `run ${control.runId}: outcome ${control.dispatchKind} refused (${code}); no fallback action taken`,
        );
        return;
      }
      entry.uncertain++;
      logger.error(
        `run ${control.runId}: outcome ${control.dispatchKind} acknowledgement lost (${errorTag(result.error)}); not switching to a contradictory action`,
      );
    };

    const dispatchOnce = async <T,>(
      kind: string,
      fn: (requestId: string) => Promise<T>,
    ): Promise<DispatchResult<T>> => {
      if (control.dispatchKind !== null) {
        // Exactly one outcome action per run, ever.
        logger.error(
          `run ${control.runId}: refusing second outcome action ${kind} after ${control.dispatchKind}`,
        );
        return {
          status: 'definite',
          error: Object.assign(new Error('outcome already dispatched'), {
            errorCode: 'INVALID_RESULT',
          }),
          requestId: '',
        };
      }
      control.dispatchKind = kind;
      // One UUID per logical operation, retained across every retry so a
      // lost acknowledgement replays server-side instead of duplicating.
      const requestId = uuid();
      let lastError: unknown = new Error('unknown');
      for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
        if (attempt > 1 && control.leaseLost) {
          return { status: 'definite', error: lastError, requestId };
        }
        try {
          const value = await withRequestTimeout(kind, () => fn(requestId));
          return { status: 'acked', value, requestId };
        } catch (err) {
          lastError = err;
          if (isDefiniteError(err)) return { status: 'definite', error: err, requestId };
          if (attempt >= MAX_TRANSPORT_ATTEMPTS || now() >= control.expiresAtMs - safetyMarginMs) {
            return { status: 'uncertain', error: err, requestId };
          }
        }
      }
      return { status: 'uncertain', error: lastError, requestId };
    };


    /**
     * Capture a valid outcome's follow-up suggestions BEFORE the
     * terminal operation (5C), one stable UUID per item assigned up
     * front and retained across that item's transport retries, so a
     * lost acknowledgement replays the same server receipt instead
     * of duplicating the issue. Returns 'abort' when no terminal
     * operation may follow (lease lost, capability missing, or an
     * uncertain creation): every unsubmitted title is then recorded
     * in the entry and logged for human recovery — never silently
     * discarded. A definite non-lease refusal (e.g. a repository
     * outside the approved scope) records that one title and moves
     * on: the valid outcome itself is not held hostage to one bad
     * suggestion, and partial successes keep their receipts.
     */
    const processFollowups = async (
      followups: CamelFollowup[] | undefined,
    ): Promise<'ok' | 'abort'> => {
      if (!followups || followups.length === 0) return 'ok';
      const titles = followups.map((f) => f.title);
      if (typeof client.createFollowup !== 'function') {
        entry.errors++;
        entry.unsubmittedFollowups.push(...titles);
        logger.error(
          `run ${control.runId}: client has no create_followup capability; unsubmitted follow-up suggestion(s) for human recovery: ${titles.join('; ')}`,
        );
        return 'abort';
      }
      const items = followups.map((followup) => ({ followup, requestId: uuid() }));
      const recordUnsubmitted = (fromIndex: number, why: string): void => {
        const remaining = items.slice(fromIndex).map((item) => item.followup.title);
        entry.unsubmittedFollowups.push(...remaining);
        logger.error(
          `run ${control.runId}: ${why}; unsubmitted follow-up suggestion(s) for human recovery: ${remaining.join('; ')}`,
        );
      };
      for (let i = 0; i < items.length; i++) {
        const { followup, requestId } = items[i]!;
        if (control.leaseLost) {
          entry.lostLease = 1;
          recordUnsubmitted(i, `lease lost (${control.lostReason ?? 'lost'})`);
          return 'abort';
        }
        let done = false;
        for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
          if (control.leaseLost) {
            entry.lostLease = 1;
            recordUnsubmitted(i, `lease lost (${control.lostReason ?? 'lost'})`);
            return 'abort';
          }
          try {
            const captured = await withRequestTimeout('create_followup', () =>
              client.createFollowup({
                runId: control.runId,
                requestId,
                title: followup.title,
                ...(followup.descriptionMd !== undefined
                  ? { descriptionMd: followup.descriptionMd }
                  : {}),
                ...(followup.repositoryIds !== undefined
                  ? { repositoryIds: followup.repositoryIds }
                  : {}),
              }),
            );
            if (captured.outcome !== 'merged') entry.followupsCreated++;
            done = true;
            break;
          } catch (err) {
            if (isDefiniteError(err)) {
              const code = errorTag(err);
              if (LEASE_LOST_CODES.has(code)) {
                control.leaseLost = true;
                control.lostReason = code;
                entry.lostLease = 1;
                recordUnsubmitted(i, `follow-up creation refused (${code}) and the lease is lost`);
                return 'abort';
              }
              entry.errors++;
              entry.unsubmittedFollowups.push(followup.title);
              logger.error(
                `run ${control.runId}: follow-up "${followup.title}" refused (${code}); recorded for human recovery, continuing with the outcome`,
              );
              break;
            }
            if (attempt >= MAX_TRANSPORT_ATTEMPTS || now() >= control.expiresAtMs - safetyMarginMs) {
              entry.uncertain++;
              recordUnsubmitted(
                i,
                `follow-up creation acknowledgement lost (${errorTag(err)}); the server receipt under request ${requestId} may already exist — do not re-propose under a new id`,
              );
              return 'abort';
            }
          }
        }
      }
      return 'ok';
    };

    const dispatchRelease = async (
      reason: ManagedReleaseReason,
      retryable: boolean,
      onAckedExtra?: () => void,
    ): Promise<void> => {
      const result = await dispatchOnce(`release:${reason}`, (requestId) =>
        client.releaseWork(control.runId, requestId, reason, retryable),
      );
      applyDispatch(result, () => {
        entry.released++;
        onAckedExtra?.();
      });
    };

    try {
      // Renewal starts at acquisition, covering workspace setup below.
      scheduleRenewal(control);

      // --- QA deploy wait: never test (or spawn) before the deployed app
      // runs the merged commit or a newer one that contains it. Lease renewal
      // keeps running meanwhile.
      if (claimedWork.kind === 'qa') {
        const target = claimedWork.qaTarget ?? null;
        if (target === null) {
          logger.error(`run ${control.runId}: QA work carries no qaTarget; holding as invalid_result`);
          await dispatchRelease('invalid_result', false, () => {
            entry.invalidResult++;
          });
          return entry;
        }
        logger.info(
          `run ${control.runId}: waiting up to ${Math.round(target.deployTimeoutMs / 1000)}s for ${target.healthUrl} to report the merged commit or a newer one that contains it`,
        );
        const waited = await waitForDeploy({
          healthUrl: target.healthUrl,
          targetShas: target.mergeCommitShas.map((entryItem) => entryItem.sha),
          containsTarget: createDeployedCommitCheck({
            repositories: claimedWork.repositories,
            targets: target.mergeCommitShas,
            mappings: config.repositories,
            root: config.managedWorkspaceRoot,
            homeDir: deps.homeDir,
            cwd: deps.cwd,
            ...(claimedWork.projectSlug !== undefined
              ? { projectSlug: claimedWork.projectSlug }
              : {}),
            signal: control.childAbort.signal,
            now,
          }),
          timeoutMs: target.deployTimeoutMs,
          fetchFn,
          now,
          sleep,
          shouldStop: () => control.leaseLost,
        });
        if (control.leaseLost || waited.status === 'aborted') {
          entry.lostLease = 1;
          logger.error(`run ${control.runId}: lease lost during the deploy wait; not spawning`);
          return entry;
        }
        if (waited.status === 'timeout') {
          logger.error(
            `run ${control.runId}: deployed app never reported the merged commit or a newer one containing it within the timeout (last reported: ${waited.lastObserved ?? 'none'}); releasing as deploy_not_observed, no child spawned`,
          );
          await dispatchRelease('deploy_not_observed', false, () => {
            entry.failed++;
          });
          return entry;
        }
        deployedCommit = waited.commit;
        const qaLevel = target.level === 'deploy_check' ? 'deploy_check' : 'full';
        if (qaLevel === 'deploy_check') {
          const healthOk = await healthUrlReturnsOk(target.healthUrl, fetchFn);
          if (control.leaseLost) {
            entry.lostLease = 1;
            logger.error(`run ${control.runId}: lease lost during the deploy check; submitting nothing`);
            return entry;
          }
          if (!healthOk) {
            logger.error(
              `run ${control.runId}: health URL did not return OK after the deploy was observed; releasing as deploy_not_observed, no child spawned`,
            );
            await dispatchRelease('deploy_not_observed', false, () => {
              entry.failed++;
            });
            return entry;
          }
          const submitFn: ManagedSubmitFn | undefined =
            deps.submitWork ??
            (typeof client.submitWork === 'function'
              ? (input) =>
                  client.submitWork(input.runId, input.requestId, input.submission, input.usage)
              : undefined);
          if (!submitFn) {
            logger.error(
              `run ${control.runId}: deploy check succeeded but the client has no submit capability; holding as invalid_result`,
            );
            await dispatchRelease('invalid_result', false, () => {
              entry.invalidResult++;
            });
            return entry;
          }
          const report = [
            `Deploy check of ${target.sourceIssueKey}.`,
            `Observed commit: ${waited.commit}.`,
            `Health URL ${target.healthUrl} returned OK.`,
            'Product criteria were not tested.',
          ].join(' ');
          const result = await dispatchOnce('submit', (requestId) =>
            submitFn({
              runId: control.runId,
              requestId,
              submission: {
                summary: report,
                checks: [
                  {
                    criterionId: 'deploy',
                    result: 'pass',
                    evidence: `Health URL returned OK and reported commit ${waited.commit}.`,
                  },
                ],
                artifacts: [{ role: 'qa_report', kind: 'report', value: report }],
              },
            }),
          );
          applyDispatch(result, () => {
            entry.submitted++;
            qaSubmitted = true;
          });
          return entry;
        }
        logger.info(`run ${control.runId}: deployed app reports ${waited.commit}; starting QA`);
      }

      // --- Workspace (3B) before any spawn ---------------------------------
      // Resume refs (5C): the full work context carries known-good
      // commits from earlier deliveries; fetch it once here and pass
      // the in-scope refs into 3B provisioning so a retry resumes
      // from the last verified commits instead of the approved base.
      // A failed fetch degrades to base-SHA provisioning — the
      // post-provision revalidation below still gates the spawn.
      let resumeRefs: ResumeRef[] | undefined;
      try {
        const ctxWork = await getWorkContextWithRetries(claimedWork.runId);
        resumeRefs = resumeRefsFromWork(ctxWork, claimedWork);
      } catch {
        resumeRefs = undefined;
      }
      try {
        if (usesWorkBranch(claimedWork.kind) && !claimedWork.workBranch) {
          throw new WorkspaceSetupError(
            'managed work carries no workBranch; refusing to provision a branch-less workspace for code-changing work',
          );
        }
        workspace = await prepareFn(claimedWork, config.repositories, {
          root: config.managedWorkspaceRoot,
          homeDir: deps.homeDir,
          cwd: deps.cwd,
          // Implement work reuses the issue's durable workspace on its
          // stable branch. Review orders reuse a detached read-only checkout
          // in the source issue's tree; refine orders get a per-run one.
          workBranch: claimedWork.workBranch ?? null,
          // Review orders check the delivered head out inside the source
          // issue's workspace tree instead of a throwaway run directory.
          sourceIssueKey:
            claimedWork.kind === 'review' || claimedWork.kind === 'qa'
              ? (claimedWork.sourceIssueKey ?? null)
              : null,
          checkoutKind: claimedWork.kind === 'qa' ? 'qa' : 'review',
          ...(claimedWork.projectSlug !== undefined
            ? { projectSlug: claimedWork.projectSlug }
            : {}),
          ...(resumeRefs !== undefined ? { resume: resumeRefs } : {}),
        });
      } catch (err) {
        if (control.leaseLost) {
          entry.lostLease = 1;
          logger.error(`run ${control.runId}: lease lost during workspace setup; not spawning`);
          return entry;
        }
        entry.setupBlocked = 1;
        const setupErr = err instanceof WorkspaceSetupError ? err : null;
        const retained = setupErr?.retainedPaths ?? [];
        if (retained.length > 0) {
          entry.retainedWorkspacePaths.push(...retained);
          logger.error(
            `run ${control.runId}: workspace setup retained path(s): ${retained.join(', ')}`,
          );
        }
        if (retained.length > 0 || setupErr === null) {
          // Uncertain local state (or an untyped failure): hold for a
          // human instead of retrying into a possibly dirty checkout.
          await dispatchRelease('workspace_uncertain', false);
        } else {
          // Typed setup block (e.g. missing folder/mapping): ask a
          // structured question, with no local paths sent to the server.
          const repoNote =
            setupErr.repositoryId !== undefined
              ? ` for repository ${setupErr.repositoryId}`
              : '';
          const result = await dispatchOnce('ask:setup', (requestId) =>
            client.askRunQuestion(control.runId, requestId, {
              questionMd: `Runner cannot start an agent session: managed workspace provisioning failed${repoNote} before any child started (WORKSPACE_SETUP_BLOCKED). Fix the local runner workspace mapping or checkout on the runner machine, then answer this question.`,
              recommendedDefaultMd:
                'Recheck: verify the local repository mapping and sync state on the runner machine, then answer; the next attempt retries workspace setup (an existing issue workspace is reused).',
              handoffMd:
                'Runner workspace setup was blocked before any child process started; no work was attempted in this run.',
            }),
          );
          applyDispatch(result, () => {
            entry.questioned++;
          });
        }
        return entry;
      }

      if (control.leaseLost) {
        entry.lostLease = 1;
        logger.error(`run ${control.runId}: lease lost before spawn; not spawning`);
        return entry;
      }

      // --- Revalidate the lease before spawn -------------------------------
      let freshWork: ManagedWorkPayload;
      try {
        freshWork = await getWorkContextWithRetries(control.runId);
      } catch (err) {
        if (isDefiniteError(err)) {
          control.leaseLost = true;
          entry.lostLease = 1;
          logger.error(
            `run ${control.runId}: lease revalidation refused (${errorTag(err)}); not spawning, not releasing`,
          );
        } else {
          entry.uncertain++;
          entry.errors++;
          logger.error(
            `run ${control.runId}: lease revalidation outcome uncertain (${errorTag(err)}); not spawning — recover the lease state or permit expiry`,
          );
        }
        return entry;
      }
      const freshExpires = Date.parse(freshWork.expiresAt);
      if (!Number.isNaN(freshExpires)) control.expiresAtMs = freshExpires;

      if (freshWork.scopeVersion !== claimedWork.scopeVersion || !sameRepoIds(freshWork, claimedWork)) {
        entry.errors++;
        logger.error(
          `run ${control.runId}: revalidated work scope/repositories differ from the claim; not spawning into the provisioned workspace`,
        );
        return entry;
      }
      const claimedSlug = claimedWork.projectSlug?.trim() ?? '';
      const freshSlug = freshWork.projectSlug?.trim() ?? '';
      if (claimedSlug !== freshSlug) {
        entry.errors++;
        logger.error(
          `run ${control.runId}: revalidated projectSlug differs from the claim; not spawning into the provisioned workspace`,
        );
        return entry;
      }

      // Strict model tuple verification before spawn (7A review C1):
      // when the work carries a full required tuple, the locally
      // configured tuple must equal it field-by-field (profile id,
      // provider, exact model, reasoning). Servers that send only
      // `requiredModelProfileId` fall back to id equality. A mismatch
      // (or no local profile for strict work) holds the run —
      // released non-retryable as an invalid result — and never
      // starts another command or profile.
      const requiredTuple = freshWork.requiredModelProfile ?? null;
      const requiredProfileId = freshWork.requiredModelProfileId ?? requiredTuple?.profileId ?? null;
      const configured = config.modelProfile;
      const tupleMismatchFields: string[] = [];
      if (requiredTuple !== null) {
        if (configured === undefined) {
          tupleMismatchFields.push('profileId (none configured)');
        } else {
          if (configured.profileId !== requiredTuple.profileId) tupleMismatchFields.push('profileId');
          if (configured.provider !== requiredTuple.provider) tupleMismatchFields.push('provider');
          if (configured.model !== requiredTuple.model) tupleMismatchFields.push('model');
          if ((configured.reasoningEffort ?? undefined) !== (requiredTuple.reasoningEffort ?? undefined)) {
            tupleMismatchFields.push('reasoningEffort');
          }
        }
      } else if (requiredProfileId !== null && configured?.profileId !== requiredProfileId) {
        tupleMismatchFields.push('profileId');
      }
      if (tupleMismatchFields.length > 0) {
        entry.policyBlocked = 1;
        logger.error(
          `run ${control.runId}: model tuple mismatch on ${tupleMismatchFields.join(', ')} — work requires profile ${requiredTuple?.profileId ?? requiredProfileId} (${requiredTuple ? `${requiredTuple.provider}/${requiredTuple.model}` : 'id only'}), local runner profile is ${configured ? `${configured.profileId} (${configured.provider}/${configured.model})` : 'none configured'}; holding without spawning (profiles are never substituted)`,
        );
        await dispatchRelease('invalid_result', false);
        return entry;
      }

      // Placeholder block (7A review I4): a command template that
      // references model placeholders needs a configured profile to
      // expand them; without one the spawn is blocked typed instead
      // of silently expanding empty strings.
      if (
        config.modelProfile === undefined &&
        /\{(model_profile|model_provider|model|reasoning_effort)\}/.test(config.agentCommand)
      ) {
        entry.policyBlocked = 1;
        logger.error(
          `run ${control.runId}: agent command template references model placeholders but no model profile is configured (RUNNER_MODEL_*); refusing to spawn with empty expansion — no model profile configured`,
        );
        await dispatchRelease('invalid_result', false);
        return entry;
      }

      if (control.expiresAtMs - now() <= safetyMarginMs) {
        const renewed = await heartbeatNow(control);
        if (!renewed || control.leaseLost) {
          if (control.leaseLost) entry.lostLease = 1;
          else entry.uncertain++;
          logger.error(`run ${control.runId}: lease too close to expiry to spawn safely`);
          return entry;
        }
        if (control.expiresAtMs - now() <= safetyMarginMs) {
          entry.uncertain++;
          logger.error(`run ${control.runId}: renewed lease still too close to expiry to spawn`);
          return entry;
        }
      }
      if (control.leaseLost) {
        entry.lostLease = 1;
        return entry;
      }

      // --- Per-run outcome path, outside the tracked worktrees ------------
      const outcomeRootResolved = isAbsolute(outcomeRootOption)
        ? resolve(outcomeRootOption)
        : resolve(cwdBase, outcomeRootOption);
      const workspaceCwdResolved = resolve(workspace.cwd);
      if (isInside(outcomeRootResolved, workspaceCwdResolved)) {
        entry.setupBlocked = 1;
        logger.error(
          `run ${control.runId}: outcome root is inside the provisioned workspace; refusing to spawn`,
        );
        await dispatchRelease('workspace_uncertain', false);
        return entry;
      }
      outcomeDir = join(outcomeRootResolved, `run-${control.runId}`);
      resultPath = join(outcomeDir, 'result.json');
      try {
        await mkdir(outcomeDir, { recursive: true, mode: 0o700 });
        const lst = await lstat(outcomeDir);
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          throw new Error('outcome directory is not a private directory');
        }
      } catch {
        entry.setupBlocked = 1;
        logger.error(`run ${control.runId}: cannot create private outcome directory; refusing to spawn`);
        await dispatchRelease('workspace_uncertain', false);
        return entry;
      }

      const missingPathRepo = freshWork.repositories.find(
        (r) => workspace?.pathsByRepositoryId[r.id] === undefined,
      );
      if (missingPathRepo) {
        entry.setupBlocked = 1;
        logger.error(
          `run ${control.runId}: workspace has no path for repository ${missingPathRepo.id}; refusing to spawn`,
        );
        await dispatchRelease('workspace_uncertain', false);
        return entry;
      }

      const workBranch = usesWorkBranch(freshWork.kind) ? (freshWork.workBranch ?? null) : null;
      const appendixEntries = [...freshWork.repositories]
        .sort((a, b) => a.id - b.id)
        .map((repo) => ({
          repositoryId: repo.id,
          slug: repo.slug,
          path: workspace!.pathsByRepositoryId[repo.id]!,
          branch: workBranch ?? '(detached read-only checkout, no branch)',
          revision: workspace!.revisions[repo.id] ?? repo.baseSha ?? '',
        }));
      let skillAppendixIndex = freshWork.skillIndex ?? claimedWork.skillIndex ?? null;
      let skillPaths: Record<string, string> = {};
      if (skillAppendixIndex) {
        const gitUrl = config.skillPackGitUrl?.trim();
        if (!gitUrl) {
          entry.setupBlocked = 1;
          logger.error(
            `run ${control.runId}: work carries a skill index but RUNNER_SKILL_PACK_GIT_URL is unset; refusing to spawn`,
          );
          const result = await dispatchOnce('ask:setup', (requestId) =>
            client.askRunQuestion(control.runId, requestId, {
              questionMd:
                'Runner cannot start an agent session: managed workspace provisioning failed before any child started (WORKSPACE_SETUP_BLOCKED). Fix the local runner workspace mapping or checkout on the runner machine, then answer this question.',
              recommendedDefaultMd:
                'Recheck: set RUNNER_SKILL_PACK_GIT_URL to the skill pack git URL on the runner machine, then answer; the next attempt retries workspace setup (an existing issue workspace is reused).',
              handoffMd:
                'Runner workspace setup was blocked before any child process started; no work was attempted in this run.',
            }),
          );
          applyDispatch(result, () => {
            entry.questioned++;
          });
          return entry;
        }
        if (!skillAppendixIndex.pinSha) {
          entry.setupBlocked = 1;
          logger.error(
            `run ${control.runId}: skill index pin SHA is missing; refusing to spawn`,
          );
          const result = await dispatchOnce('ask:setup', (requestId) =>
            client.askRunQuestion(control.runId, requestId, {
              questionMd:
                'Runner cannot start an agent session: managed workspace provisioning failed before any child started (WORKSPACE_SETUP_BLOCKED). Fix the local runner workspace mapping or checkout on the runner machine, then answer this question.',
              recommendedDefaultMd:
                'Recheck: pin the project skill pack to a commit SHA, then answer; the next attempt retries workspace setup (an existing issue workspace is reused).',
              handoffMd:
                'Runner skill materialization was blocked before any child process started; no work was attempted in this run.',
            }),
          );
          applyDispatch(result, () => {
            entry.questioned++;
          });
          return entry;
        }
        try {
          const homeDir = deps.homeDir ?? homedir();
          const rootInput = config.managedWorkspaceRoot?.trim();
          if (!rootInput) {
            throw new WorkspaceSetupError(
              'no managed workspace root configured: set RUNNER_MANAGED_WORKSPACE_ROOT to a dedicated local directory for managed workspaces',
            );
          }
          const rootRaw = expandHome(rootInput, homeDir);
          const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(cwdBase, rootRaw);
          await mkdir(rootAbs, { recursive: true });
          const managedRoot = await realpath(rootAbs);
          const claimedSlug = claimedWork.projectSlug?.trim();
          const freshSlug = freshWork.projectSlug?.trim();
          if (claimedSlug && freshSlug && claimedSlug !== freshSlug) {
            throw new WorkspaceSetupError(
              `managed work projectSlug changed from "${claimedSlug}" to "${freshSlug}" after claim; refusing to split the run workspace`,
            );
          }
          const projectSlug = claimedSlug || freshSlug;
          if (projectSlug && !isSafeProjectSlug(projectSlug)) {
            throw new WorkspaceSetupError(
              `managed work projectSlug "${projectSlug}" is not a safe directory component`,
            );
          }
          if (!managedRoot) {
            throw new WorkspaceSetupError(
              'skill materialization requires a managed workspace containment root',
            );
          }
          if (!workspace) {
            throw new WorkspaceSetupError(
              'skill materialization requires a provisioned workspace',
            );
          }
          // `<workspace dir>/.skills/<stage>` sits beside the worktrees, outside
          // every git tree, and is rebuilt from scratch on each run.
          const skillsRoot = join(workspace.dir, '.skills');
          const destDir = join(skillsRoot, skillAppendixIndex.role);
          for (const worktree of Object.values(workspace.pathsByRepositoryId)) {
            const worktreeAbs = resolve(worktree);
            const destAbs = resolve(destDir);
            if (destAbs === worktreeAbs || isInside(destAbs, worktreeAbs)) {
              throw new WorkspaceSetupError(
                `skill destination ${destDir} is inside a git worktree; refusing to dirty the checkout`,
              );
            }
          }
          skillRunDir = workspace.dir;
          skillDestDir = skillsRoot;
          await rm(skillsRoot, { recursive: true, force: true });
          const skills = await materializeFn({
            gitUrl,
            pinSha: skillAppendixIndex.pinSha,
            skillIds: skillAppendixIndex.skillIds,
            alwaysOnRulePath: skillAppendixIndex.alwaysOnRulePath,
            destDir,
            containmentRoot: managedRoot,
          });
          skillPaths = skills.skillPaths;
        } catch (err) {
          if (control.leaseLost) {
            entry.lostLease = 1;
            logger.error(`run ${control.runId}: lease lost during skill materialization; not spawning`);
            return entry;
          }
          entry.setupBlocked = 1;
          const setupErr = err instanceof WorkspaceSetupError ? err : null;
          if (setupErr === null) {
            logger.error(
              `run ${control.runId}: skill materialization failed (${err instanceof Error ? err.message : String(err)}); not spawning`,
            );
            await dispatchRelease('workspace_uncertain', false);
          } else {
            const result = await dispatchOnce('ask:setup', (requestId) =>
              client.askRunQuestion(control.runId, requestId, {
                questionMd:
                  'Runner cannot start an agent session: managed workspace provisioning failed before any child started (WORKSPACE_SETUP_BLOCKED). Fix the local runner workspace mapping or checkout on the runner machine, then answer this question.',
                recommendedDefaultMd:
                  'Recheck: verify the skill pack URL, pin SHA, and selected skills on the runner machine, then answer; the next attempt retries workspace setup (an existing issue workspace is reused).',
                handoffMd:
                  'Runner skill materialization was blocked before any child process started; no work was attempted in this run.',
              }),
            );
            applyDispatch(result, () => {
              entry.questioned++;
            });
          }
          return entry;
        }
      }

      let downloadedAttachments: DownloadedAttachment[] = [];
      if (attachmentsFeatureAdvertised) {
        if (!workspace) {
          entry.errors++;
          logger.error(`run ${control.runId}: attachment download requires a provisioned workspace; not spawning`);
          await dispatchRelease('workspace_uncertain', false);
          return entry;
        }
        if (typeof client.downloadAttachment !== 'function') {
          entry.errors++;
          logger.error(
            `run ${control.runId}: server advertises issue_attachments but this client cannot download; not spawning`,
          );
          await dispatchRelease('crash', true);
          return entry;
        }
        try {
          const homeDir = deps.homeDir ?? homedir();
          const rootInput = config.managedWorkspaceRoot?.trim();
          let containmentRoot: string | undefined;
          if (rootInput) {
            const rootRaw = expandHome(rootInput, homeDir);
            const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(deps.cwd ?? process.cwd(), rootRaw);
            containmentRoot = (await realpath(rootAbs).catch(() => null)) ?? undefined;
          }
          const files = freshWork.attachments ?? [];
          downloadedAttachments = await materializeAttachments({
            workspaceDir: workspace.dir,
            worktreePaths: Object.values(workspace.pathsByRepositoryId),
            files,
            containmentRoot,
            download: async (id) => {
              let lastError: unknown = new Error('unknown');
              for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
                try {
                  return await withRequestTimeout('download_attachment', () =>
                    client.downloadAttachment!(id),
                  );
                } catch (err) {
                  lastError = err;
                  if (attempt >= MAX_TRANSPORT_ATTEMPTS) break;
                  await sleep(attachmentDownloadRetryDelayMs(err, attempt));
                }
              }
              throw lastError;
            },
          });
        } catch (err) {
          if (control.leaseLost) {
            entry.lostLease = 1;
            logger.error(`run ${control.runId}: lease lost during attachment download; not spawning`);
            return entry;
          }
          const detail = err instanceof Error ? err.message : String(err);
          logger.error(
            `run ${control.runId}: attachment download failed after retries (${detail}); not spawning`,
          );
          await dispatchRelease(
            err instanceof AttachmentDownloadError ? 'workspace_uncertain' : 'crash',
            err instanceof AttachmentDownloadError ? false : true,
          );
          return entry;
        }
      }

      const workspacePrompt = withWorkspaceAppendix(freshWork.prompt, appendixEntries, {
        workBranch,
        notes: workspace.notes,
        sandboxTools: childEnvSource.TASKBOARD_SANDBOX_TOOLS === '1',
        deployedCommit,
      });
      const skilledPrompt = skillAppendixIndex
        ? withSkillAppendix(workspacePrompt, skillAppendixIndex, skillPaths)
        : workspacePrompt;
      const attachedPrompt = attachmentsFeatureAdvertised
        ? `${skilledPrompt.endsWith('\n') ? skilledPrompt : `${skilledPrompt}\n`}\n${buildAttachmentAppendix(downloadedAttachments)}\n`
        : skilledPrompt;
      const prompt = `${attachedPrompt}\n${buildOutcomeInstructions({ runId: freshWork.runId, resultPath })}\n`;
      const childEnv = buildManagedChildEnv(childEnvSource, {
        TASKBOARD_ISSUE_KEY: freshWork.issueKey,
        TASKBOARD_RUN_ID: String(freshWork.runId),
        TASKBOARD_RESULT_PATH: resultPath,
        // The verified local profile, passed exactly as configured
        // (7A) — non-secret identifiers only, never a fallback chain.
        ...(config.modelProfile
          ? {
              TASKBOARD_MODEL_PROFILE_ID: config.modelProfile.profileId,
              TASKBOARD_MODEL_PROVIDER: config.modelProfile.provider,
              TASKBOARD_MODEL: config.modelProfile.model,
              ...(config.modelProfile.reasoningEffort !== undefined
                ? { TASKBOARD_MODEL_REASONING_EFFORT: config.modelProfile.reasoningEffort }
                : {}),
            }
          : {}),
      });

      // Approved wall-time cycle limit (7A) caps the local spawn
      // timeout; it can only shorten, never extend, the runner's own.
      const wallCapMs = freshWork.cycleLimits?.maxWallTimeMs;
      const effectiveTimeoutMs =
        typeof wallCapMs === 'number' && wallCapMs > 0
          ? Math.min(config.runTimeoutMs, wallCapMs)
          : config.runTimeoutMs;

      entry.spawned = 1;
      if (usage !== null) {
        usageRecorded.add(control.runId);
        usage.record(now());
      }
      const outcome: SpawnOutcome = await spawner.spawn({
        commandTemplate: config.agentCommand,
        prompt,
        issueKey: freshWork.issueKey,
        folder: workspace.cwd,
        cwd: workspace.cwd,
        env: childEnv,
        timeoutMs: effectiveTimeoutMs,
        killGraceMs: config.killGraceMs,
        signal: control.childAbort.signal,
        resultPath,
        runId: freshWork.runId,
        modelProfile: config.modelProfile,
      });

      if (control.leaseLost || outcome.aborted === true) {
        entry.lostLease = 1;
        logger.error(
          `run ${control.runId}: child aborted after lease loss (${control.lostReason ?? 'aborted'}); no outcome action taken`,
        );
        return entry;
      }

      // Nonzero/timeout/spawn-error before a confirmed outcome: bounded
      // release codes only — raw child output never leaves this process.
      if (outcome.timedOut) {
        await dispatchRelease('timeout', true, () => {
          entry.failed++;
        });
        return entry;
      }
      const cleanExit = outcome.error === undefined && outcome.exitCode === 0;
      // A signal may have cut the child off mid-task, so only its own exit
      // lets the outcome file speak for the run.
      const selfExited = outcome.error === undefined && outcome.exitCode !== null;
      const limit = !cleanExit && selfExited ? detectAgentLimit(outcome, now()) : null;
      // Set before any await, so no other slot claims in between.
      const until = limit === null ? null : cooldown.hit(now(), limit.resetAt);

      // Completion is the outcome document, never stdout or the exit code: a
      // CLI can exit nonzero after the work is done.
      let childOutcome: ChildOutcome | null = null;
      let rejection: unknown;
      if (selfExited) {
        try {
          childOutcome = await readOutcomeFile(resultPath, freshWork.runId);
        } catch (err) {
          rejection = err;
        }
      }

      if (!cleanExit) {
        const exit = `exit ${outcome.exitCode ?? outcome.signal ?? 'none'}`;
        const kept = childOutcome === null ? '' : '; keeping its valid outcome';
        if (limit !== null) {
          logger.warn(
            `run ${control.runId}: agent account limit (${exit}): ${JSON.stringify(sanitizeHint(limit.line, knownSecrets))}; not claiming new work until ${new Date(until!).toISOString()} (${limit.resetAt === null ? 'default backoff' : 'reset reported by the CLI'})${kept}`,
          );
        } else {
          const hint =
            outcome.error !== undefined
              ? sanitizeHint(outcome.error, knownSecrets)
              : failureHint(outcome, knownSecrets);
          logger[childOutcome === null ? 'error' : 'warn'](
            `run ${control.runId}: agent command failed (${exit}): ${hint === '' ? 'no output' : JSON.stringify(hint)}${kept}`,
          );
        }
        if (childOutcome === null) {
          if (limit !== null) {
            // A server without the feature only knows `crash`, which counts an attempt.
            await dispatchRelease(usageLimitReleaseAdvertised ? 'usage_limit' : 'crash', true);
          } else {
            await dispatchRelease('crash', true, () => {
              entry.failed++;
            });
          }
          return entry;
        }
      }
      // A no-op while a cool-down is still running.
      cooldown.clear(now());

      if (childOutcome === null) {
        // Local log only: the release carries no detail, and the file is removed.
        logger.error(
          `run ${control.runId}: outcome file rejected: ${JSON.stringify((rejection instanceof Error ? rejection.message : String(rejection)).slice(0, 300))}`,
        );
        await dispatchRelease('invalid_result', false, () => {
          entry.invalidResult++;
        });
        return entry;
      }

      if (childOutcome.type === 'question') {
        if ((await processFollowups(childOutcome.followups)) === 'abort') {
          return entry;
        }
        const result = await dispatchOnce('ask:question', (requestId) =>
          client.askRunQuestion(childOutcome.runId, requestId, {
            questionMd: childOutcome.questionMd,
            options: childOutcome.options,
            recommendedDefaultMd: childOutcome.recommendedDefaultMd,
            handoffMd: childOutcome.handoffMd,
            ...(childOutcome.usage !== undefined ? { usage: childOutcome.usage } : {}),
          }),
        );
        applyDispatch(result, () => {
          entry.questioned++;
        });
        return entry;
      }

      if ((await processFollowups(childOutcome.followups)) === 'abort') {
        return entry;
      }
      // Real submit adapter (4A): the client's `submitWork` HTTP call is
      // the default; an injected adapter (tests) overrides it. A client
      // with no submit capability at all holds the run as an invalid
      // result — a valid submission is never half-submitted.
      const submitFn: ManagedSubmitFn | undefined =
        deps.submitWork ??
        (typeof client.submitWork === 'function'
          ? (input) =>
              client.submitWork(input.runId, input.requestId, input.submission, input.usage)
          : undefined);
      if (!submitFn) {
        logger.error(
          `run ${control.runId}: valid submission received but the client has no submit capability; holding as invalid_result`,
        );
        await dispatchRelease('invalid_result', false, () => {
          entry.invalidResult++;
        });
        return entry;
      }
      const result = await dispatchOnce('submit', (requestId) =>
        submitFn({
          runId: childOutcome.runId,
          requestId,
          submission: childOutcome.submission,
          ...(childOutcome.usage !== undefined ? { usage: childOutcome.usage } : {}),
        }),
      );
      applyDispatch(result, () => {
        entry.submitted++;
        if (claimedWork.kind === 'qa') qaSubmitted = true;
      });
      return entry;
    } catch (err) {
      entry.errors++;
      logger.error(`run ${control.runId}: runner error (${errorTag(err)}); no outcome inferred`);
      return entry;
    } finally {
      control.finished = true;
      stopRenewal(control);
      // Workspace cleanup runs after the outcome dispatch above (3B rules:
      // clean worktrees removed, dirty/unpushed/uncertain retained+reported).
      if (workspace) {
        try {
          const cleanup = await workspace.cleanup();
          if (workspace.persistent) {
            logger.info(`run ${control.runId}: issue workspace kept for the next attempt at ${workspace.dir}`);
          }
          if (cleanup.retainedPaths.length > 0) {
            entry.retainedWorkspacePaths.push(...cleanup.retainedPaths);
            logger.warn(
              `run ${control.runId}: retained workspace path(s) for recovery: ${cleanup.retainedPaths.join(', ')}`,
            );
          } else if (!workspace.persistent) {
            // Clean worktrees are gone; leftover skill copies or attachments
            // would keep the run directory from being removed.
            if (skillDestDir) {
              await rm(skillDestDir, { recursive: true, force: true }).catch(() => undefined);
            }
            await rm(join(workspace.dir, '.attachments'), { recursive: true, force: true }).catch(
              () => undefined,
            );
            await rmdir(skillRunDir ?? workspace.dir).catch(() => undefined);
          }
        } catch {
          entry.retainedWorkspacePaths.push(workspace.cwd);
          logger.error(
            `run ${control.runId}: workspace cleanup uncertain; retained at ${workspace.cwd}`,
          );
        }
      }
      // QA is the last stage of the source issue: once its outcome is
      // recorded, remove the whole issue workspace under the safe rules
      // (clean + pushed/merged only; anything else is retained and reported).
      // A review run removes only its own `.review/` checkout: QA may run on
      // another runner, so nothing else would ever clear it on this host.
      const reviewDone = claimedWork.kind === 'review';
      if (qaSubmitted || reviewDone) {
        const sourceKey = claimedWork.qaTarget?.sourceIssueKey ?? claimedWork.sourceIssueKey ?? null;
        const slug = claimedWork.projectSlug?.trim() ?? '';
        if (sourceKey !== null && slug !== '') {
          try {
            const cleaned = await cleanupIssueFn({
              root: config.managedWorkspaceRoot,
              homeDir: deps.homeDir,
              cwd: deps.cwd,
              projectSlug: slug,
              issueKey: sourceKey,
              ...(qaSubmitted ? {} : { only: 'review' as const }),
            });
            if (cleaned.removedPaths.length > 0) {
              logger.info(
                `run ${control.runId}: removed ${sourceKey} workspace worktree(s): ${cleaned.removedPaths.join(', ')}`,
              );
            }
            if (cleaned.retainedPaths.length > 0) {
              entry.retainedWorkspacePaths.push(...cleaned.retainedPaths);
              logger.warn(
                `run ${control.runId}: retained ${sourceKey} workspace path(s) (dirty, unpushed or unverified): ${cleaned.retainedPaths.join(', ')}`,
              );
            }
          } catch {
            logger.error(`run ${control.runId}: ${sourceKey} workspace cleanup failed; left in place`);
          }
        }
      }
      // The outcome file is private per-run output: remove best-effort
      // without ever following a symlink the child may have planted.
      if (outcomeDir && resultPath) {
        await rm(resultPath, { force: true }).catch(() => undefined);
        await rmdir(outcomeDir).catch(() => undefined);
      }
    }
  }

  async function getWorkContextWithRetries(runId: number): Promise<ManagedWorkPayload> {
    let lastError: unknown = new Error('unknown');
    for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
      try {
        return await withRequestTimeout('get_work_context', () =>
          client.getWorkContext(runId),
        );
      } catch (err) {
        lastError = err;
        if (isDefiniteError(err) || attempt >= MAX_TRANSPORT_ATTEMPTS) throw err;
      }
    }
    throw lastError;
  }

  function sameRepoIds(a: ManagedWorkPayload, b: ManagedWorkPayload): boolean {
    const idsA = a.repositories.map((r) => r.id).sort((x, y) => x - y);
    const idsB = b.repositories.map((r) => r.id).sort((x, y) => x - y);
    return idsA.length === idsB.length && idsA.every((id, i) => id === idsB[i]);
  }

  function launch(work: ManagedWorkPayload): Promise<EntryResult> {
    const raw = executeRun(work);
    const tracked = raw.then(
      (r) => r,
      (err: unknown) => {
        logger.error(`run ${work.runId}: runner error (${errorTag(err)})`);
        const entry = emptyEntry();
        entry.errors = 1;
        return entry;
      },
    );
    inFlight.set(work.runId, tracked);
    void tracked.then(() => {
      if (inFlight.get(work.runId) === tracked) inFlight.delete(work.runId);
    });
    return tracked;
  }

  type ClaimOutcome =
    | { kind: 'work'; work: ManagedWorkPayload }
    | { kind: 'null'; retryAfterMs: number }
    | { kind: 'error'; error: unknown; definite: boolean };

  async function claimOnce(): Promise<ClaimOutcome> {
    // The server drops a reported pause when the agent claims.
    reportedPause = null;
    // One UUID per logical claim, retained across its transport retries.
    const requestId = uuid();
    let lastError: unknown = new Error('unknown');
    for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
      try {
        const acq = await withRequestTimeout('claim_next_issue', () =>
          client.claimNextIssue({
            agentId: agentId!,
            ...(projectKey !== undefined ? { projectKey } : {}),
            requestId,
          }),
        );
        if (acq.work === null) return { kind: 'null', retryAfterMs: acq.retryAfterMs };
        return { kind: 'work', work: acq.work };
      } catch (err) {
        lastError = err;
        if (isDefiniteError(err)) return { kind: 'error', error: err, definite: true };
        if (attempt >= MAX_TRANSPORT_ATTEMPTS) break;
      }
    }
    return { kind: 'error', error: lastError, definite: false };
  }

  function agentMissing(): boolean {
    return agentId === undefined || !Number.isInteger(agentId) || agentId < 1;
  }

  /**
   * Usage cap gate. Claimed runs that have not spawned yet count against
   * the cap so concurrent claims cannot overshoot it. `resumeAt` is set
   * only when recorded starts alone fill the window.
   */
  type UsageGate = { paused: boolean; resumeAt: number | null; reason?: RunnerPauseReason };

  function usageGate(): UsageGate {
    const at = now();
    const cooling = cooldown.until(at);
    if (cooling !== null) return { paused: true, resumeAt: cooling, reason: 'account_limit' };
    if (usage === null) return { paused: false, resumeAt: null };
    const starts = usage.count(at);
    const unrecorded = [...inFlight.keys()].filter((id) => !usageRecorded.has(id)).length;
    if (starts + unrecorded < usage.maxRuns) return { paused: false, resumeAt: null };
    return {
      paused: true,
      resumeAt: starts >= usage.maxRuns ? usage.oldestExpiresAt(at) : null,
      reason: 'usage_cap',
    };
  }

  /**
   * Tells the server why nothing is being claimed. Only for the owner's
   * information: it never throws, and a failure is retried at the next check.
   */
  async function reportPause(gate: UsageGate): Promise<void> {
    const { reason, resumeAt } = gate;
    if (!pauseReportAdvertised || reason === undefined || resumeAt === null) return;
    const key = `${reason}:${resumeAt}`;
    if (key === reportedPause) return;
    reportedPause = key;
    try {
      await withRequestTimeout('report_runner_pause', () =>
        client.reportRunnerPause!({ reason, until: new Date(resumeAt).toISOString() }),
      );
    } catch (err) {
      if (reportedPause === key) reportedPause = null;
      logger.warn(`could not report the pause to the server (${errorTag(err)})`);
    }
  }

  function logUsagePause(resumeAt: number | null): void {
    if (resumeAt === null) return;
    if (usagePauseLoggedFor === resumeAt) return;
    usagePauseLoggedFor = resumeAt;
    if (cooldown.until(now()) !== null) {
      logger.warn(
        `agent account limit cool-down: not claiming work until ${new Date(resumeAt).toISOString()}`,
      );
      return;
    }
    logger.warn(
      `usage cap reached (${usage!.maxRuns} runs per ${usage!.windowMs} ms); not claiming work until ${new Date(resumeAt).toISOString()}`,
    );
  }

  async function pollOnce(): Promise<ManagedPollSummary> {
    const summary = emptySummary();
    if (cycling) return summary;
    cycling = true;
    const launches: Array<Promise<EntryResult>> = [];
    try {
      if (agentMissing()) {
        summary.errors++;
        logger.error(
          'Refusing to claim managed work: no agent id configured (RUNNER_AGENT_ID); nothing claimed',
        );
        return summary;
      }
      if (!capabilityVerified) {
        const refusal = await verifyCapabilities();
        if (refusal !== null) {
          summary.errors++;
          logger.error(`Refusing to claim managed work: ${refusal}`);
          return summary;
        }
      }
      while (!stopped && inFlight.size < capacity) {
        const gate = usageGate();
        if (gate.paused) {
          logUsagePause(gate.resumeAt);
          break;
        }
        usagePauseLoggedFor = null;
        const claim = await claimOnce();
        if (claim.kind === 'error') {
          summary.errors++;
          if (!claim.definite) summary.uncertain++;
          logger.error(
            `claim_next_issue failed (${errorTag(claim.error)}); not starting a second process for an uncertain claim`,
          );
          break;
        }
        if (claim.kind === 'null') break;
        const claimedWork = claim.work;
        if (!validManagedWork(claimedWork)) {
          summary.errors++;
          logger.error('claim_next_issue returned malformed work; not spawning');
          break;
        }
        if (seenRunIds.has(claimedWork.runId)) {
          summary.duplicateRejected++;
          logger.error(
            `run ${claimedWork.runId}: duplicate/replayed acquisition rejected; not spawning a second process`,
          );
          break;
        }
        seenRunIds.add(claimedWork.runId);
        summary.claimed++;
        launches.push(launch(claimedWork));
      }
      const results =
        launches.length > 0 ? await Promise.allSettled(launches) : [];
      for (const settled of results) {
        if (settled.status !== 'fulfilled') {
          summary.errors++;
          continue;
        }
        const r = settled.value;
        summary.spawned += r.spawned;
        summary.submitted += r.submitted;
        summary.questioned += r.questioned;
        summary.released += r.released;
        summary.invalidResult += r.invalidResult;
        summary.failed += r.failed;
        summary.setupBlocked += r.setupBlocked;
        summary.policyBlocked += r.policyBlocked;
        summary.lostLease += r.lostLease;
        summary.uncertain += r.uncertain;
        summary.errors += r.errors;
        summary.retainedWorkspacePaths.push(...r.retainedWorkspacePaths);
        summary.followupsCreated += r.followupsCreated;
        summary.unsubmittedFollowups.push(...r.unsubmittedFollowups);
      }
      await reportPause(usageGate());
      return summary;
    } finally {
      summary.usagePaused = usageGate().paused;
      if (usage !== null) {
        summary.usageStarts = usage.count(now());
        summary.usageMaxRuns = usage.maxRuns;
      }
      cycling = false;
    }
  }

  function waitUsable(): boolean {
    return waitFeatureAdvertised && typeof client.waitForWork === 'function';
  }

  /**
   * Idle wake-hint phase (7D): long-poll `wait_for_work` until a hint
   * reports a change, an in-flight run settles (preserving the
   * refill-on-finish behavior), stop() fires, the fallback deadline
   * passes, or the hint path refuses — in which case the caller
   * sleeps the remaining fallback and polling continues unchanged.
   * Sequential by construction: one pending wait per idle runner.
   * A changed hint never spawns anything by itself; the caller
   * re-enters the authoritative claim loop.
   */
  async function waitForHint(
    fallbackDeadlineMs: number,
  ): Promise<'changed' | 'settled' | 'fallback' | 'refused' | 'stopped'> {
    type WaitRace =
      | { kind: 'hint'; v: { revision: Record<string, number>; changed: boolean } }
      | { kind: 'error'; err: unknown }
      | { kind: 'stop' }
      | { kind: 'settled' };
    while (!stopped && waitUsable()) {
      const remainingMs = fallbackDeadlineMs - now();
      if (remainingMs <= 0) return 'fallback';
      const timeoutMs = effectiveWaitTimeoutMs(remainingMs, requestTimeoutMs);
      if (timeoutMs <= 0) return 'refused';
      let raced: WaitRace;
      try {
        const waitPromise = withRequestTimeout('wait_for_work', () =>
          client.waitForWork!({
            agentId: agentId!,
            ...(projectKey !== undefined ? { projectKey } : {}),
            afterRevision: { ...waitRevision },
            timeoutMs,
          }),
        );
        const racers: Array<Promise<WaitRace>> = [
          waitPromise.then(
            (v): WaitRace => ({ kind: 'hint', v }),
            (err): WaitRace => ({ kind: 'error', err }),
          ),
          stopPromise.then((): WaitRace => ({ kind: 'stop' })),
        ];
        if (inFlight.size > 0) {
          racers.push(
            Promise.race([...inFlight.values()]).then((): WaitRace => ({ kind: 'settled' })),
          );
        }
        raced = await Promise.race(racers);
      } catch (err) {
        raced = { kind: 'error', err };
      }
      if (raced.kind === 'stop') return 'stopped';
      if (raced.kind === 'settled') return 'settled';
      if (raced.kind === 'error') {
        if (managedErrorCodeOf(raced.err) === 'UNSUPPORTED_PROTOCOL') {
          waitFeatureAdvertised = false;
          logger.warn(
            'wait_for_work refused as unsupported by this server; falling back to periodic polling',
          );
        } else {
          logger.error(
            `wait_for_work failed (${errorTag(raced.err)}); falling back to the periodic claim`,
          );
        }
        return 'refused';
      }
      // Monotonic merge: an out-of-order response never rewinds the
      // stored map, so the next wait compares against the newest seen.
      for (const [key, value] of Object.entries(raced.v.revision)) {
        if (Number.isInteger(value) && value >= 0) {
          waitRevision[key] = Math.max(waitRevision[key] ?? -1, value);
        }
      }
      if (raced.v.changed) return 'changed';
      // Unchanged timeout: wait again within the same fallback budget.
    }
    return stopped ? 'stopped' : 'refused';
  }

  // A pending timer keeps the process alive, so the loop's own waits are
  // cancelled by stop(). Sleeps inside a run are left alone: it has to drain.
  const idleTimers = new Set<() => void>();

  function idleSleep(ms: number): Promise<void> {
    if (deps.sleep) return deps.sleep(ms);
    return new Promise<void>((res) => {
      const cancel = (): void => {
        clearTimeoutFn(handle);
        idleTimers.delete(cancel);
        res();
      };
      const handle = setTimeoutFn(cancel, ms);
      idleTimers.add(cancel);
    });
  }

  async function waitOrStop(ms: number): Promise<void> {
    if (ms <= 0 || stopped) return;
    await Promise.race([idleSleep(ms), stopPromise]);
  }

  async function run(): Promise<void> {
    if (polling) return;
    polling = true;
    stopped = false;
    stopPromise = new Promise<void>((res) => {
      resolveStop = res;
    });
    try {
      while (!stopped) {
        if (agentMissing()) {
          logger.error(
            'Managed supervisor has no agent id configured (RUNNER_AGENT_ID); waiting to retry',
          );
          await waitOrStop(config.pollIntervalMs);
          continue;
        }
        if (!capabilityVerified) {
          const refusal = await verifyCapabilities();
          if (refusal !== null) {
            logger.error(`Refusing to claim managed work: ${refusal}`);
            await waitOrStop(config.pollIntervalMs);
            continue;
          }
        }
        let fillWaitMs: number | null = null;
        let usageWaitMs: number | null = null;
        while (!stopped && inFlight.size < capacity) {
          const gate = usageGate();
          if (gate.paused) {
            logUsagePause(gate.resumeAt);
            // Not awaited: a slow server must not hold up the loop.
            void reportPause(gate);
            if (gate.resumeAt !== null) {
              usageWaitMs = Math.min(
                Math.max(gate.resumeAt - now(), 1_000),
                USAGE_PAUSE_MAX_SLEEP_MS,
              );
            }
            break;
          }
          usagePauseLoggedFor = null;
          const claim = await claimOnce();
          if (claim.kind === 'error') {
            logger.error(
              `claim_next_issue failed (${errorTag(claim.error)}); backing off before the next poll`,
            );
            fillWaitMs = config.pollIntervalMs;
            break;
          }
          if (claim.kind === 'null') {
            fillWaitMs = boundedRetryDelay(claim.retryAfterMs, random);
            break;
          }
          if (!validManagedWork(claim.work)) {
            logger.error('claim_next_issue returned malformed work; backing off');
            fillWaitMs = config.pollIntervalMs;
            break;
          }
          if (seenRunIds.has(claim.work.runId)) {
            logger.error(
              `run ${claim.work.runId}: duplicate/replayed acquisition rejected; backing off`,
            );
            fillWaitMs = config.pollIntervalMs;
            break;
          }
          seenRunIds.add(claim.work.runId);
          launch(claim.work);
        }
        if (stopped) break;
        if (usageWaitMs !== null) {
          // A paused runner claims nothing, and the server reports a silent
          // one as offline. Any authenticated call counts as a check-in.
          await withRequestTimeout('get_capabilities', () => client.getCapabilities()).catch(
            () => undefined,
          );
          if (stopped) break;
          const waits: Array<Promise<unknown>> = [waitOrStop(usageWaitMs)];
          if (inFlight.size > 0) waits.push(Promise.race([...inFlight.values()]));
          await Promise.race(waits);
          continue;
        }
        if (fillWaitMs !== null) {
          // Idle phase after an empty claim (7D): the fallback deadline
          // is the server's retry-after plus jitter from that claim.
          // When wake hints are advertised and fit this transport,
          // long-poll until a hint/finish/deadline; otherwise sleep
          // the remainder exactly as before. Either way the next
          // claim is authoritative — periodic fallback is retained.
          const fallbackDeadlineMs = now() + fillWaitMs;
          let hintOutcome: Awaited<ReturnType<typeof waitForHint>> | null = null;
          if (waitUsable() && effectiveWaitTimeoutMs(fillWaitMs, requestTimeoutMs) > 0) {
            hintOutcome = await waitForHint(fallbackDeadlineMs);
          }
          if (!stopped && (hintOutcome === null || hintOutcome === 'refused')) {
            const remainingMs = fallbackDeadlineMs - now();
            if (remainingMs > 0) {
              const waits: Array<Promise<unknown>> = [waitOrStop(remainingMs)];
              if (inFlight.size > 0) waits.push(Promise.race([...inFlight.values()]));
              await Promise.race(waits);
            }
          }
          continue;
        }
        const waits: Array<Promise<unknown>> = [];
        if (inFlight.size > 0) {
          waits.push(Promise.race([...inFlight.values()]));
        }
        if (waits.length === 0) waits.push(waitOrStop(config.pollIntervalMs));
        await Promise.race(waits);
      }
      // Drain accepted runs: renewal timers keep running inside each run
      // control until its outcome is acknowledged or its timeout fires;
      // stop() never aborts a child mid-write by itself.
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
    } finally {
      polling = false;
    }
  }

  return {
    pollOnce,
    run,
    stop: () => {
      stopped = true;
      resolveStop?.();
      for (const cancel of [...idleTimers]) cancel();
    },
    inFlightRunIds: () => [...inFlight.keys()],
  };
}
