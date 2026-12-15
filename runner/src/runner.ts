import type { RunnerConfig } from './config.js';
import { resolveRepoFolder } from './prompt.js';
import type { AgentSpawner, SpawnOutcome } from './spawner.js';
import {
  isClaimConflict,
  type CapabilitiesPayload,
  type IssueDetailPayload,
  type IssueSummaryPayload,
  type TaskboardClient,
} from './taskboardClient.js';

/**
 * Runner core: poll for ready work, claim it, spawn one fresh agent
 * session per run, and react to how the run ends.
 *
 * State kept in memory for the life of the process:
 * - `inFlight`: issues with a live agent session (never double-spawned).
 * - `retries`: per issue, consecutive crash/timeout count + next allowed
 *   attempt time (exponential backoff, capped). Restarting the runner
 *   resets these counters — v1 keeps no on-disk runner state.
 *
 * Resume protocol (structured questions only): the runner polls only
 * `todo` + agent issues. An agent's structured question blocks the
 * issue server-side and answering it returns the issue to `todo`, where
 * the atomic claim picks it up again with the answer in the fresh
 * context. Ordinary comments — including replies to free-form blocked
 * issues — never resume anything; a free-form blocked issue needs an
 * explicit human move to `todo`. The runner never patches
 * `blocked -> in_progress` itself.
 *
 * Outcome handling after a spawn:
 * - timeout / non-zero exit / spawn error -> failure comment, then a
 *   conditional release back to `todo` (only when the server advertises
 *   `conditional_release` and the claim stamp captured at claim time is
 *   present and still current), or stop retrying at the cap (left
 *   `in_progress` for a human).
 * - clean exit -> done from the runner's side. The agent owns calling
 *   `complete_issue`; the runner does not infer completion from comments.
 */

export interface RunnerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const consoleLogger: RunnerLogger = {
  info: (m) => console.log(`[runner] ${m}`),
  warn: (m) => console.warn(`[runner] ${m}`),
  error: (m) => console.error(`[runner] ${m}`),
};

export interface RunnerDeps {
  client: TaskboardClient;
  spawner: AgentSpawner;
  config: RunnerConfig;
  logger?: RunnerLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  exists?: (path: string) => boolean;
  homeDir: string;
  cwd: string;
  /** Base environment for agent children; `RUNNER_API_TOKEN` is stripped. */
  childEnv?: Record<string, string | undefined>;
}

export interface PollSummary {
  claimed: number;
  spawned: number;
  skippedConflict: number;
  /** Managed-family issues skipped via explicit project mode (4C). */
  skippedManaged: number;
  deferredBackoff: number;
  capped: number;
  failed: number;
  folderBlocked: number;
  clean: number;
  errors: number;
}

export interface Runner {
  pollOnce(): Promise<PollSummary>;
  /** Poll until `stop()` is called. Per-cycle errors are logged, not thrown. */
  run(): Promise<void>;
  stop(): void;
  /** Test/diagnostic introspection. */
  retryCount(issueKey: string): number;
}

type RunOutcome = 'clean' | 'failed' | 'folder-blocked' | 'aborted';

interface RunResult {
  outcome: RunOutcome;
  spawned: boolean;
}

interface RetryState {
  count: number;
  nextAllowedAt: number;
}

/**
 * Wire-contract requirements this runner needs from the server (v1). The
 * check runs via `tools/list` discovery plus `get_capabilities` at the
 * start of every poll cycle, before anything is claimed or moved — an old
 * server without the server-rendered prompt must never be worked against
 * with a locally re-rendered prompt. Never guess the deployment version
 * from the tool count alone: the capability payload is authoritative.
 */
const REQUIRED_SERVER_FEATURES = ['server_prompt', 'structured_questions'] as const;
const REQUIRED_TOOLS = [
  'add_comment',
  'ask_question',
  'claim_issue',
  'get_capabilities',
  'get_issue',
  'get_issue_context',
  'list_issues',
  'update_issue',
] as const;

/** Legacy queue order: priority first, then ascending issue id. */
const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

function queueIdOf(issue: IssueSummaryPayload): number {
  if (typeof issue.id === 'number') return issue.id;
  const suffix = Number(issue.key.split('-').pop());
  return Number.isFinite(suffix) ? suffix : Number.MAX_SAFE_INTEGER;
}

export function sortLegacyQueue(issues: IssueSummaryPayload[]): IssueSummaryPayload[] {
  return [...issues].sort((a, b) => {
    const rankA = PRIORITY_RANK[a.priority ?? 'none'] ?? PRIORITY_RANK.none;
    const rankB = PRIORITY_RANK[b.priority ?? 'none'] ?? PRIORITY_RANK.none;
    return rankA - rankB || queueIdOf(a) - queueIdOf(b);
  });
}

/**
 * Builds the environment handed to agent children: the runner's own
 * environment minus the runner API token (the agent authenticates to
 * Taskboard through its own MCP client configuration), so a spawned
 * command cannot read or exfiltrate the runner's credential from env.
 */
export function buildChildEnv(
  source: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'RUNNER_API_TOKEN') continue;
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function emptySummary(): PollSummary {
  return {
    claimed: 0,
    spawned: 0,
    skippedConflict: 0,
    skippedManaged: 0,
    deferredBackoff: 0,
    capped: 0,
    failed: 0,
    folderBlocked: 0,
    clean: 0,
    errors: 0,
  };
}

function describeSpawnFailure(outcome: SpawnOutcome): string {
  if (outcome.timedOut) return 'timed out';
  if (outcome.error) return `failed to spawn/run cleanly (${outcome.error})`;
  return `exited with code ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`;
}

export function createRunner(deps: RunnerDeps): Runner {
  const { client, spawner, config } = deps;
  const logger = deps.logger ?? consoleLogger;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const exists = deps.exists ?? (() => false);
  const baseChildEnv = buildChildEnv(deps.childEnv ?? process.env);

  const inFlight = new Set<string>();
  const retries = new Map<string, RetryState>();
  // Features from the latest successful capability check; the conditional
  // retry release is only attempted when the server advertises it.
  let serverFeatures: string[] = [];
  let cycling = false;
  let stopped = false;
  let resolveStop: (() => void) | undefined;
  let stopPromise: Promise<void> | null = null;

  async function safeAddComment(issueKey: string, bodyMd: string): Promise<void> {
    try {
      await client.addComment(issueKey, bodyMd);
    } catch (err) {
      logger.error(
        `${issueKey}: failed to post runner comment: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function safeUpdate(
    issueKey: string,
    patch: Parameters<TaskboardClient['updateIssue']>[1],
  ): Promise<boolean> {
    try {
      await client.updateIssue(issueKey, patch);
      return true;
    } catch (err) {
      logger.error(
        `${issueKey}: failed to update issue: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async function safeGetIssue(issueKey: string): Promise<IssueDetailPayload | null> {
    try {
      return await client.getIssue(issueKey);
    } catch (err) {
      logger.warn(
        `${issueKey}: failed to re-read issue after run: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Discovery-then-capabilities check, run before any claim.
   * Returns a human-readable refusal reason, or null when the server is
   * capable. Old servers fail at the first step: their `tools/list`
   * has no `get_capabilities`.
   */
  async function verifyServerCapabilities(): Promise<string | null> {
    let advertised: string[];
    try {
      advertised = await client.listTools();
    } catch (err) {
      return `server capability discovery via tools/list failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!advertised.includes('get_capabilities')) {
      return (
        'server does not advertise get_capabilities via tools/list; ' +
        'upgrade the Taskboard server before running this runner (deploy the server before upgraded runners)'
      );
    }
    let capabilities: CapabilitiesPayload;
    try {
      capabilities = await client.getCapabilities();
    } catch (err) {
      return `get_capabilities failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (capabilities.protocolVersion !== 1) {
      return `unsupported capabilities protocolVersion ${String(capabilities.protocolVersion)} (this runner speaks version 1)`;
    }
    const missingFeatures = REQUIRED_SERVER_FEATURES.filter(
      (f) => !capabilities.features.includes(f),
    );
    if (missingFeatures.length > 0) {
      return `server capabilities missing required feature(s): ${missingFeatures.join(', ')} (reported: ${capabilities.features.join(', ') || 'none'})`;
    }
    const missingFromList = REQUIRED_TOOLS.filter((t) => !advertised.includes(t));
    if (missingFromList.length > 0) {
      return `tools/list does not advertise required tool(s): ${missingFromList.join(', ')}`;
    }
    const missingFromCaps = REQUIRED_TOOLS.filter((t) => !capabilities.tools.includes(t));
    if (missingFromCaps.length > 0) {
      return `get_capabilities does not report required tool(s): ${missingFromCaps.join(', ')}`;
    }
    serverFeatures = [...capabilities.features];
    return null;
  }

  async function handleFailure(
    issueKey: string,
    reason: string,
    outcome?: SpawnOutcome,
    claimedAt?: string | null,
  ): Promise<void> {
    const previous = retries.get(issueKey);
    const attempts = (previous?.count ?? 0) + 1;
    const capReached = attempts >= config.maxRetries;
    const backoffMs = capReached
      ? 0
      : Math.min(
          config.retryMaxBackoffMs,
          config.retryBackoffMs * 2 ** (attempts - 1),
        );
    retries.set(issueKey, {
      count: attempts,
      nextAllowedAt: capReached ? Number.POSITIVE_INFINITY : now() + backoffMs,
    });

    const tail = (outcome?.stderrTail || outcome?.stdoutTail || outcome?.error || '')
      .trim()
      .slice(-1_500);
    const detail = tail ? `\n\nLast output:\n${tail}` : '';

    if (capReached) {
      await safeAddComment(
        issueKey,
        `Runner: agent run ${reason} — attempt ${attempts}/${config.maxRetries}. Retry cap reached; leaving the issue \`in_progress\` for a human. Move it back to \`todo\` (after fixing the cause) to retry.${detail}`,
      );
      logger.error(
        `${issueKey}: retry cap reached (${attempts}/${config.maxRetries}); leaving in_progress for a human`,
      );
      return;
    }

    // Legacy retry only via a conditional server write: the release to
    // todo applies only while the exact claim captured at claim time is
    // still current. A missing capability or stamp, or a refused
    // conditional write (cancelled/changed claim, completion, open PR,
    // open question), leaves the issue untouched for owner review —
    // never an unconditional fallback PATCH.
    let releaseNote: string;
    if (!serverFeatures.includes('conditional_release')) {
      releaseNote =
        'Left `in_progress` for owner review: the server does not advertise `conditional_release`, so no automatic retry release was attempted. Move it to `todo` manually after review to retry.';
      logger.error(
        `${issueKey}: conditional_release not advertised; leaving in_progress for owner review`,
      );
    } else if (!claimedAt) {
      releaseNote =
        'Left `in_progress` for owner review: the claim stamp from claim time is missing, so no automatic retry release was attempted. Move it to `todo` manually after review to retry.';
      logger.error(
        `${issueKey}: claim stamp missing; leaving in_progress for owner review`,
      );
    } else if (await safeUpdate(issueKey, { status: 'todo', ifClaimedAt: claimedAt })) {
      releaseNote = `Released back to \`todo\`; will retry after a ${backoffMs} ms backoff.`;
      logger.warn(`${issueKey}: conditionally released to todo after failure (attempt ${attempts})`);
    } else {
      releaseNote =
        'Left `in_progress` for owner review: the conditional release was refused (claim changed/cancelled, completion since claim, open PR, or open question). Move it to `todo` manually after review to retry.';
      logger.error(
        `${issueKey}: conditional release refused; leaving in_progress for owner review`,
      );
    }
    await safeAddComment(
      issueKey,
      `Runner: agent run ${reason} — attempt ${attempts}/${config.maxRetries}. ${releaseNote}${detail}`,
    );
  }

  async function handleFolderBlocked(
    issueKey: string,
    reason: string,
  ): Promise<RunOutcome> {
    logger.error(`${issueKey}: cannot spawn agent — ${reason}`);
    // A structured question carries the fix request; answering it is
    // what returns the issue to todo for a fresh claim. No retry charge
    // and no magic `Question:` comment. If the write fails the state is
    // unresolved: report it and leave the issue alone (never requeue
    // unconditionally) for owner review.
    try {
      await client.askQuestion(issueKey, {
        questionMd: `Runner cannot start an agent session: ${reason}. Fix the repository folder (set \`folder_hint\` or create the workspace folder), then answer this question.`,
        recommendedDefaultMd:
          'Recheck: verify the folder exists (or correct folder_hint), then the runner claims the issue again and spawns a fresh session.',
      });
    } catch (err) {
      logger.error(
        `${issueKey}: folder blocked but the structured question write failed (${err instanceof Error ? err.message : String(err)}); state unresolved — leaving the issue for owner review`,
      );
    }
    return 'folder-blocked';
  }

  async function executeRun(
    issueKey: string,
    claimedAt: string | null,
  ): Promise<RunResult> {
    let spawned = false;
    try {
      // Re-read the claim outcome (post-automation) before spawning:
      // automations run inside claim_issue and may have moved the issue
      // or reassigned it. Only an agent-assigned in_progress claim with
      // no pending structured question may spawn.
      const detail = await safeGetIssue(issueKey);
      if (!detail || detail.status !== 'in_progress' || detail.assigneeKind !== 'agent') {
        logger.error(
          `${issueKey}: claim outcome uncertain after re-read (status ${detail?.status ?? 'unknown'}, assignee ${detail?.assigneeKind ?? 'unknown'}); not spawning, leaving for owner review`,
        );
        return { outcome: 'aborted', spawned };
      }

      const ctx = await client.getIssueContext(issueKey);
      if (ctx.pendingQuestion) {
        logger.error(
          `${issueKey}: open structured question present after claim; not spawning, leaving for owner review`,
        );
        return { outcome: 'aborted', spawned };
      }
      if (ctx.issue.status !== 'in_progress') {
        logger.error(
          `${issueKey}: context status ${ctx.issue.status} is not in_progress after claim; not spawning, leaving for owner review`,
        );
        return { outcome: 'aborted', spawned };
      }
      // Defense in depth (the HTTP client already validates): a missing or
      // empty server prompt must never reach the spawner.
      if (typeof ctx.prompt !== 'string' || ctx.prompt.trim() === '') {
        throw new Error(
          `get_issue_context for ${issueKey} returned no prompt; refusing to spawn with a locally rendered substitute`,
        );
      }
      const folder = resolveRepoFolder(ctx, {
        workspaceRoot: config.workspaceRoot,
        homeDir: deps.homeDir,
        cwd: deps.cwd,
        exists,
      });
      if (!folder.ok) {
        return { outcome: await handleFolderBlocked(issueKey, folder.reason), spawned };
      }

      // Verbatim: the server's rendered prompt is the authoritative handoff.
      const prompt = ctx.prompt;
      spawned = true;
      const outcome: SpawnOutcome = await spawner.spawn({
        commandTemplate: config.agentCommand,
        prompt,
        issueKey,
        folder: folder.path,
        cwd: folder.path,
        env: {
          ...baseChildEnv,
          TASKBOARD_ISSUE_KEY: issueKey,
          // Legacy spawns pass a fully configured local profile through
          // the same spawner path (7A review I4); unset keeps legacy
          // behavior unchanged (templates must not reference model
          // placeholders, or the spawner blocks typed).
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
        },
        timeoutMs: config.runTimeoutMs,
        killGraceMs: config.killGraceMs,
        modelProfile: config.modelProfile,
      });

      if (outcome.timedOut || outcome.error || outcome.exitCode !== 0) {
        const reason = describeSpawnFailure(outcome);
        logger.error(`${issueKey}: agent run ${reason}`);
        await handleFailure(issueKey, reason, outcome, claimedAt);
        return { outcome: 'failed', spawned };
      }

      retries.delete(issueKey);
      logger.info(`${issueKey}: agent exited cleanly`);
      return { outcome: 'clean', spawned };
    } catch (err) {
      // e.g. get_issue_context failed after a successful claim. Treat it
      // like a crashed run: the conditional release puts the issue back
      // to todo only while this claim is still current.
      const reason = `runner error: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(`${issueKey}: ${reason}`);
      await handleFailure(issueKey, reason, undefined, claimedAt);
      return { outcome: 'failed', spawned };
    } finally {
      inFlight.delete(issueKey);
    }
  }

  function launch(
    issueKey: string,
    claimedAt: string | null,
    launches: Array<Promise<RunResult>>,
  ): void {
    inFlight.add(issueKey);
    launches.push(executeRun(issueKey, claimedAt));
  }

  async function pollOnce(): Promise<PollSummary> {
    const summary = emptySummary();
    if (cycling) return summary;
    cycling = true;
    const launches: Array<Promise<RunResult>> = [];

    try {
      // 0) Capability gate: discover via tools/list, then get_capabilities.
      // An incapable (old) server aborts the cycle before any claim.
      const capabilityError = await verifyServerCapabilities();
      if (capabilityError !== null) {
        summary.errors++;
        logger.error(
          `Refusing to claim work: ${capabilityError}. Upgrade the Taskboard server, then restart/continue the runner.`,
        );
        return summary;
      }

      // Todo + agent only. Blocked issues are never listed or scanned:
      // a structured answer returns its issue to todo server-side, and
      // free-form blocked issues require an explicit human move to todo.
      // The server's list order (ascending id) is retained here by
      // sorting only this legacy runner queue by priority, then id.
      let todos: IssueSummaryPayload[] = [];
      try {
        todos = sortLegacyQueue(
          await client.listIssues({
            status: 'todo',
            assigneeKind: 'agent',
          }),
        );
      } catch (err) {
        summary.errors++;
        logger.error(
          `failed to list todo issues: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      for (const issue of todos) {
        if (launches.length >= config.maxConcurrent) break;
        const key = issue.key;
        if (inFlight.has(key)) continue;

        // Managed-family projects are never legacy-polled (4C): the
        // list response carries the explicit project mode, and the
        // legacy runner skips anything that is not plainly legacy.
        // Server guards remain the backstop (legacy claim tools refuse
        // managed work), but a legacy runner must not even attempt it.
        if (issue.executionMode !== undefined && issue.executionMode !== 'legacy') {
          summary.skippedManaged++;
          logger.info(
            `${key}: skipping issue in ${issue.executionMode} project; the legacy runner only polls legacy projects (use RUNNER_MODE=managed for managed work)`,
          );
          continue;
        }

        const retry = retries.get(key);
        if (retry && retry.count >= config.maxRetries) {
          // A capped card is left in_progress, so seeing it in todo means
          // an operator explicitly reset it — clear the local cap entry.
          retries.delete(key);
          summary.capped++;
          logger.info(`${key}: capped entry cleared after explicit reset to todo`);
        } else if (retry && retry.nextAllowedAt > now()) {
          summary.deferredBackoff++;
          continue;
        }

        let claimedDetail: IssueDetailPayload;
        try {
          claimedDetail = await client.claimIssue(key);
        } catch (err) {
          if (isClaimConflict(err)) {
            summary.skippedConflict++;
            logger.info(`${key}: claim lost race (409/conflict); skipping`);
            continue;
          }
          summary.errors++;
          logger.warn(
            `${key}: claim failed (${err instanceof Error ? err.message : String(err)}); will retry next poll`,
          );
          continue;
        }
        summary.claimed++;
        launch(key, claimedDetail.claimedAt ?? null, launches);
      }
      // Await launches while still holding the cycle guard: releasing it
      // earlier would let a concurrent poll start more runs than
      // `maxConcurrent` allows.
      const results = launches.length > 0 ? await Promise.all(launches) : [];
      summary.spawned = results.filter((r) => r.spawned).length;
      for (const result of results) {
        if (result.outcome === 'clean') summary.clean++;
        else if (result.outcome === 'failed') summary.failed++;
        else if (result.outcome === 'folder-blocked') summary.folderBlocked++;
        else summary.errors++;
      }
      return summary;
    } finally {
      cycling = false;
    }
  }

  async function run(): Promise<void> {
    stopped = false;
    stopPromise = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });
    while (!stopped) {
      try {
        await pollOnce();
      } catch (err) {
        logger.error(
          `poll cycle failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (stopped) break;
      // Race the poll sleep so stop() is prompt even mid-interval; an
      // in-flight cycle still finishes before the loop observes the stop.
      await Promise.race([sleep(config.pollIntervalMs), stopPromise]);
    }
  }

  return {
    pollOnce,
    run,
    stop: () => {
      stopped = true;
      resolveStop?.();
    },
    retryCount: (issueKey) => retries.get(issueKey)?.count ?? 0,
  };
}
