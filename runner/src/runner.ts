import type { RunnerConfig } from './config.js';
import { resolveRepoFolder } from './prompt.js';
import type { AgentSpawner, SpawnOutcome } from './spawner.js';
import {
  isClaimConflict,
  type CapabilitiesPayload,
  type CommentPayload,
  type IssueDetailPayload,
  type TaskboardClient,
} from './taskboardClient.js';

/**
 * Runner core: poll for ready work, claim it, spawn one fresh agent
 * session per run, and react to how the run ends.
 *
 * State kept in memory for the life of the process:
 * - `inFlight`: issues with a live agent session (never double-spawned).
 * - `blockedWatches`: per blocked issue, the newest user comment id seen
 *   when the issue blocked. Only a *newer* user comment resumes it.
 * - `retries`: per issue, consecutive crash/timeout count + next allowed
 *   attempt time (exponential backoff, capped). Restarting the runner
 *   resets these counters — v1 keeps no on-disk runner state.
 *
 * Outcome handling after a spawn:
 * - timeout / non-zero exit / spawn error -> failure comment, release to
 *   `todo` with backoff, or stop retrying at the cap (left `in_progress`
 *   for a human; moving it back to `todo` after a runner restart retries).
 * - clean exit + issue now `blocked` -> wait for a new user comment, then
 *   resume with a fresh session seeded by a fresh `get_issue_context`.
 * - clean exit otherwise -> done from the runner's side. The agent owns
 *   calling `complete_issue`; the runner does not infer completion from
 *   comments (any comment heuristic would false-positive on progress
 *   comments).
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
  resumed: number;
  skippedConflict: number;
  deferredBackoff: number;
  capped: number;
  failed: number;
  blockedWaiting: number;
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
  blockedBaseline(issueKey: string): number | null | undefined;
  retryCount(issueKey: string): number;
}

type RunOutcome = 'clean' | 'blocked' | 'failed' | 'folder-blocked';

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
  'claim_issue',
  'get_capabilities',
  'get_issue',
  'get_issue_context',
  'list_issues',
  'update_issue',
] as const;

function commentsOf(detail: IssueDetailPayload): CommentPayload[] {
  return detail.timeline
    .filter((t): t is { kind: 'comment'; comment: CommentPayload } => t.kind === 'comment')
    .map((t) => t.comment);
}

function latestUserComment(comments: CommentPayload[]): CommentPayload | null {
  let latest: CommentPayload | null = null;
  for (const c of comments) {
    if (c.authorKind === 'user' && (latest === null || c.id > latest.id)) latest = c;
  }
  return latest;
}

/** Baseline for a blocked issue first seen by this runner process. */
export function initialBlockedWatch(comments: CommentPayload[]): {
  baselineUserCommentId: number | null;
  trigger: CommentPayload | null;
} {
  const question = [...comments]
    .filter(
      (c) => c.authorKind === 'agent' && c.bodyMd.trimStart().startsWith('Question:'),
    )
    .sort((a, b) => b.id - a.id)[0];

  if (question) {
    const answers = comments
      .filter((c) => c.authorKind === 'user' && c.id > question.id)
      .sort((a, b) => b.id - a.id);
    const trigger = answers[0] ?? null;
    if (trigger) return { baselineUserCommentId: question.id, trigger };
    const before = latestUserComment(comments.filter((c) => c.id < question.id));
    return { baselineUserCommentId: before?.id ?? null, trigger: null };
  }

  const latest = latestUserComment(comments);
  return { baselineUserCommentId: latest?.id ?? null, trigger: null };
}

/** The newest user comment strictly after `baselineId` (null baseline = any). */
export function userCommentAfter(
  comments: CommentPayload[],
  baselineId: number | null,
): CommentPayload | null {
  const threshold = baselineId ?? 0;
  let latest = latestUserComment(comments);
  if (latest !== null && latest.id <= threshold) latest = null;
  return latest;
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
    resumed: 0,
    skippedConflict: 0,
    deferredBackoff: 0,
    capped: 0,
    failed: 0,
    blockedWaiting: 0,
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
  const blockedWatches = new Map<string, { baselineUserCommentId: number | null }>();
  const retries = new Map<string, RetryState>();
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
   * Discovery-then-capabilities check, run before any claim or resume.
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
    return null;
  }

  async function handleFailure(
    issueKey: string,
    reason: string,
    outcome?: SpawnOutcome,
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
    const capNote = capReached
      ? 'Retry cap reached; leaving the issue `in_progress` for a human. Move it back to `todo` (after fixing the cause) to retry.'
      : `Released back to \`todo\`; will retry after a ${backoffMs} ms backoff (attempt ${attempts}/${config.maxRetries}).`;

    await safeAddComment(
      issueKey,
      `Runner: agent run ${reason} — attempt ${attempts}/${config.maxRetries}. ${capNote}${detail}`,
    );

    if (capReached) {
      logger.error(
        `${issueKey}: retry cap reached (${attempts}/${config.maxRetries}); leaving in_progress for a human`,
      );
      return;
    }
    if (await safeUpdate(issueKey, { status: 'todo' })) {
      logger.warn(`${issueKey}: released to todo after failure (attempt ${attempts})`);
    }
  }

  async function handleFolderBlocked(
    issueKey: string,
    reason: string,
  ): Promise<RunOutcome> {
    logger.error(`${issueKey}: cannot spawn agent — ${reason}`);
    // Starts with "Question:" so the next adoption pass treats the next
    // user comment as the answer (see `initialBlockedWatch`). The watch
    // is dropped here on purpose: the full-timeline adoption logic sets
    // the baseline relative to this comment, which the truncated
    // 10-comment context payload cannot guarantee.
    blockedWatches.delete(issueKey);
    await safeAddComment(
      issueKey,
      `Question: runner cannot start an agent session — ${reason}. Fix the repository folder (set \`folder_hint\` or create the workspace folder), then reply here; the runner will resume with a fresh agent session.`,
    );
    await safeUpdate(issueKey, { status: 'blocked', assigneeKind: 'agent' });
    return 'folder-blocked';
  }

  async function executeRun(
    issueKey: string,
    mode: 'claim' | 'resume',
  ): Promise<RunOutcome> {
    try {
      if (mode === 'resume') {
        // `claim_issue` only transitions backlog/todo, so resuming a
        // blocked issue goes through `update_issue`. The guard on this
        // path is the new-user-comment check in `pollOnce`.
        const moved = await safeUpdate(issueKey, {
          status: 'in_progress',
          assigneeKind: 'agent',
        });
        if (!moved) {
          await handleFailure(issueKey, 'could not move blocked issue back to in_progress to resume');
          return 'failed';
        }
      }

      const ctx = await client.getIssueContext(issueKey);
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
        return await handleFolderBlocked(issueKey, folder.reason);
      }

      // Verbatim: the server's rendered prompt is the authoritative handoff.
      const prompt = ctx.prompt;
      const outcome: SpawnOutcome = await spawner.spawn({
        commandTemplate: config.agentCommand,
        prompt,
        issueKey,
        folder: folder.path,
        cwd: folder.path,
        env: { ...baseChildEnv, TASKBOARD_ISSUE_KEY: issueKey },
        timeoutMs: config.runTimeoutMs,
        killGraceMs: config.killGraceMs,
      });

      if (outcome.timedOut || outcome.error || outcome.exitCode !== 0) {
        const reason = describeSpawnFailure(outcome);
        logger.error(`${issueKey}: agent run ${reason}`);
        await handleFailure(issueKey, reason, outcome);
        return 'failed';
      }

      retries.delete(issueKey);
      const detail = await safeGetIssue(issueKey);
      if (detail?.status === 'blocked') {
        const latestUser = latestUserComment(commentsOf(detail));
        blockedWatches.set(issueKey, {
          baselineUserCommentId: latestUser?.id ?? null,
        });
        logger.info(
          `${issueKey}: agent blocked the issue; waiting for a new user comment before resuming`,
        );
        return 'blocked';
      }
      logger.info(
        `${issueKey}: agent exited cleanly${detail ? ` (status ${detail.status})` : ''}`,
      );
      return 'clean';
    } catch (err) {
      // e.g. get_issue_context failed after a successful claim. Treat it
      // like a crashed run so the issue is released instead of stranded
      // in_progress with no agent.
      const reason = `runner error: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(`${issueKey}: ${reason}`);
      await handleFailure(issueKey, reason);
      return 'failed';
    } finally {
      inFlight.delete(issueKey);
    }
  }

  function launch(
    issueKey: string,
    mode: 'claim' | 'resume',
    launches: Array<Promise<RunOutcome>>,
  ): void {
    inFlight.add(issueKey);
    launches.push(executeRun(issueKey, mode));
  }

  async function pollOnce(): Promise<PollSummary> {
    const summary = emptySummary();
    if (cycling) return summary;
    cycling = true;
    const launches: Array<Promise<RunOutcome>> = [];

    try {
      // 0) Capability gate: discover via tools/list, then get_capabilities.
      // An incapable (old) server aborts the cycle before any claim/resume.
      const capabilityError = await verifyServerCapabilities();
      if (capabilityError !== null) {
        summary.errors++;
        logger.error(
          `Refusing to claim work: ${capabilityError}. Upgrade the Taskboard server, then restart/continue the runner.`,
        );
        return summary;
      }

      // 1) Blocked issues: adopt unknown ones, resume answered ones.
      let blockedIssues: Array<{ key: string }> = [];
      try {
        blockedIssues = await client.listIssues({
          status: 'blocked',
          assigneeKind: 'agent',
        });
      } catch (err) {
        summary.errors++;
        logger.error(
          `failed to list blocked issues: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      for (const issue of blockedIssues) {
        const key = issue.key;
        if (inFlight.has(key)) continue;
        const detail = await safeGetIssue(key);
        if (!detail) {
          summary.errors++;
          continue;
        }
        const comments = commentsOf(detail);
        let trigger: CommentPayload | null;
        const watch = blockedWatches.get(key);
        if (watch) {
          trigger = userCommentAfter(comments, watch.baselineUserCommentId);
        } else {
          const initial = initialBlockedWatch(comments);
          trigger = initial.trigger;
          if (!trigger) {
            blockedWatches.set(key, {
              baselineUserCommentId: initial.baselineUserCommentId,
            });
          }
        }

        if (!trigger) {
          summary.blockedWaiting++;
          continue;
        }
        if (launches.length >= config.maxConcurrent) {
          // No free slot this cycle; the trigger is recomputed next
          // cycle (watch baseline / Question logic), so nothing is lost.
          summary.blockedWaiting++;
          continue;
        }
        blockedWatches.delete(key);
        summary.resumed++;
        launch(key, 'resume', launches);
      }

      // 2) Todo issues: claim atomically, skip lost races, spawn.
      if (launches.length < config.maxConcurrent) {
        let todos: Array<{ key: string }> = [];
        try {
          todos = await client.listIssues({
            status: 'todo',
            assigneeKind: 'agent',
          });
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

          const retry = retries.get(key);
          if (retry && retry.count >= config.maxRetries) {
            summary.capped++;
            continue;
          }
          if (retry && retry.nextAllowedAt > now()) {
            summary.deferredBackoff++;
            continue;
          }

          try {
            await client.claimIssue(key);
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
          launch(key, 'claim', launches);
        }
      }
      // Await launches while still holding the cycle guard: releasing it
      // earlier would let a concurrent poll start more runs than
      // `maxConcurrent` allows.
      const outcomes = launches.length > 0 ? await Promise.all(launches) : [];
      // Folder-blocked launches never reached the spawner.
      summary.spawned = outcomes.filter((o) => o !== 'folder-blocked').length;
      for (const outcome of outcomes) {
        if (outcome === 'clean') summary.clean++;
        else if (outcome === 'failed') summary.failed++;
        else if (outcome === 'folder-blocked') summary.folderBlocked++;
        // 'blocked' runs are counted via blockedWaiting on the next cycle.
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
    blockedBaseline: (issueKey) =>
      blockedWatches.get(issueKey)?.baselineUserCommentId,
    retryCount: (issueKey) => retries.get(issueKey)?.count ?? 0,
  };
}
