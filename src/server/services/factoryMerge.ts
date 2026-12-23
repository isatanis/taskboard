import { and, asc, desc, eq, lt, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  comments,
  deliveries,
  deliveryArtifacts,
  issues,
  projectFactoryProfiles,
  pullRequestMergeRequests,
  pullRequests,
  repositories,
  reviewRequests,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { deriveWorkBranch } from '../lib/workBranch.js';
import type {
  GitHubAppClient,
  GitHubCheckRunList,
  GitHubCombinedStatus,
} from '../github/client.js';
import { applyFactoryRepairTx } from './factoryCycles.js';
import { clearNoChecksWait, NO_CHECKS_OUTCOME, recordNoChecksWait } from './mergeWait.js';
import { createReconcileDeliveryService } from './reconcileDelivery.js';
import {
  INDEPENDENT_REVIEW_REQUIRED,
  INDEPENDENT_REVIEW_STALE,
  loadReviewGateState,
} from './reviews.js';
import { bumpContext } from './workContext.js';

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const MERGE_ONLY_BLOCKED_REASONS: ReadonlySet<string> = new Set(['required_pr_unverified']);
const PRE_REVIEW_BLOCKED_REASONS: ReadonlySet<string> = new Set([
  ...MERGE_ONLY_BLOCKED_REASONS,
  INDEPENDENT_REVIEW_REQUIRED,
  INDEPENDENT_REVIEW_STALE,
]);
const REPAIRABLE_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'timed_out']);
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'neutral', 'skipped']);

export const MAX_CI_FAILURES = 10;
export const CI_FAILURE_DETAIL_CHARS = 2048;
export const MERGE_SWEEP_LIMIT = 25;
/** GitHub computes mergeability lazily; a first read of a new head is often unknown. */
const MERGEABILITY_RETRY_MS = [1_000, 2_000];
/** Later looks at a head whose mergeability stayed unknown: no event reports it. */
export const MERGEABILITY_RECHECK_MS = [30_000, 120_000, 600_000];
/** An attempt that never recorded an outcome (crash) may be claimed again after this long. */
const ATTEMPT_STALE_MS = 10 * 60 * 1000;

export interface FailedCheck {
  name: string;
  detail: string;
}

export interface ChecksSummary {
  /**
   * `red` covers repairable failures (listed in `failures`) and blocking
   * conclusions with nothing to repair (cancelled, action required);
   * `pending` means something is still queued or running; `none` means
   * nothing is wrong but nothing passed either (no checks registered, or
   * only skipped and neutral runs), which must never merge.
   */
  state: 'green' | 'pending' | 'red' | 'none';
  failures: FailedCheck[];
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Fold the check runs and the combined commit status of one head SHA into
 * a single verdict. Green needs at least one successful run or status: a
 * commit is unchecked for a while after every push.
 */
export function summarizeChecks(
  runs: GitHubCheckRunList,
  combined: GitHubCombinedStatus,
): ChecksSummary {
  const failures: FailedCheck[] = [];
  let blocked = false;
  let pending = runs.totalCount > runs.runs.length;
  let succeeded = combined.totalCount > 0 && combined.state === 'success';

  for (const run of runs.runs) {
    if (run.status !== 'completed') {
      pending = true;
      continue;
    }
    const conclusion = run.conclusion ?? '';
    if (conclusion === 'success') succeeded = true;
    if (PASSING_CONCLUSIONS.has(conclusion)) continue;
    if (REPAIRABLE_CONCLUSIONS.has(conclusion)) {
      const detail = [run.outputTitle, run.outputSummary]
        .filter((part): part is string => part !== null && part.trim() !== '')
        .join('\n');
      failures.push({
        name: run.name,
        detail: truncate(detail === '' ? `${run.name} ${conclusion}` : detail, CI_FAILURE_DETAIL_CHARS),
      });
    } else {
      blocked = true;
    }
  }

  if (combined.totalCount > 0) {
    if (combined.state === 'failure' || combined.state === 'error') {
      const failed = combined.statuses.filter(
        (status) => status.state === 'failure' || status.state === 'error',
      );
      if (failed.length === 0) blocked = true;
      for (const status of failed) {
        failures.push({
          name: status.context,
          detail: truncate(status.description ?? `${status.context} ${status.state}`, CI_FAILURE_DETAIL_CHARS),
        });
      }
    } else if (combined.state !== 'success') {
      pending = true;
    }
  }

  if (failures.length > 0 || blocked) {
    return { state: 'red', failures: failures.slice(0, MAX_CI_FAILURES) };
  }
  if (pending) return { state: 'pending', failures: [] };
  return { state: succeeded ? 'green' : 'none', failures: [] };
}

export type FactoryMergeOutcome =
  | 'skipped'
  | 'pending'
  | 'no_checks'
  | 'merged'
  | 'repaired'
  | 'held'
  | 'error';

export type FactoryMergeGitHubClient = Pick<
  GitHubAppClient,
  'getPullRequest' | 'listCheckRuns' | 'getCombinedStatus' | 'mergePullRequest'
>;

function asMergeClient(
  candidate: Partial<FactoryMergeGitHubClient> | null | undefined,
): FactoryMergeGitHubClient | null {
  return candidate?.getPullRequest &&
    candidate.listCheckRuns &&
    candidate.getCombinedStatus &&
    candidate.mergePullRequest
    ? (candidate as FactoryMergeGitHubClient)
    : null;
}

export interface FactoryMergeServiceDeps {
  /** Partial fakes (review-only clients) simply disable merging. */
  githubClient?: Partial<FactoryMergeGitHubClient> | null;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Runs a deferred re-evaluation; the default timer is cancelled on shutdown. */
  schedule?: (task: () => Promise<unknown>, ms: number) => void;
}

const pendingMergeTimers = new Set<NodeJS.Timeout>();
const inFlightMergeTasks = new Set<Promise<unknown>>();
let mergeBackgroundStopped = false;

function scheduleMergeRecheck(task: () => Promise<unknown>, ms: number): void {
  if (mergeBackgroundStopped) return;
  const timer = setTimeout(() => {
    pendingMergeTimers.delete(timer);
    if (mergeBackgroundStopped) return;
    const running = Promise.resolve()
      .then(task)
      .catch(() => undefined)
      .finally(() => {
        inFlightMergeTasks.delete(running);
      });
    inFlightMergeTasks.add(running);
  }, ms);
  timer.unref();
  pendingMergeTimers.add(timer);
}

/** Drop delayed merge rechecks that have not started; in-flight ones still finish. */
export function stopFactoryMergeBackground(): void {
  mergeBackgroundStopped = true;
  for (const timer of pendingMergeTimers) clearTimeout(timer);
  pendingMergeTimers.clear();
}

export async function waitForFactoryMergeIdle(): Promise<void> {
  await Promise.allSettled([...inFlightMergeTasks]);
}

export function resetFactoryMergeBackground(): void {
  mergeBackgroundStopped = false;
  for (const timer of pendingMergeTimers) clearTimeout(timer);
  pendingMergeTimers.clear();
}

export interface FactoryMergeService {
  /**
   * Re-evaluate one submitted implement order: queue a CI repair when its
   * pull request has failing checks, otherwise merge it when the merge gate
   * holds. Never throws; a missing GitHub client skips.
   */
  evaluateOrder(orderId: number, options?: { retryErrors?: boolean }): Promise<FactoryMergeOutcome>;
  /** Trigger after a review verdict: only a `pass` can lead to a merge. */
  mergeForReviewRequest(reviewRequestId: number): Promise<FactoryMergeOutcome>;
  /** A check suite or commit status finished for a head SHA of a registered repository. */
  handleHeadChecksReported(args: { githubRepoId: number; headSha: string }): Promise<number>;
  /**
   * Queue the conflict repair for a submitted delivery whose pull request is
   * already `dirty`, without waiting for its review. Never throws.
   */
  repairKnownConflict(orderId: number): Promise<FactoryMergeOutcome>;
  /** A merge can make the repository's other submitted pull requests conflict. */
  handleRepositoryMerged(repositoryId: number): Promise<number>;
  /** Bounded reconcile sweep of one project's submitted implement orders. */
  sweepProject(projectId: number, limit?: number): Promise<{ scanned: number; merged: number }>;
}

interface PrTarget {
  pullRequestId: number;
  fullName: string;
  number: number;
  branch: string | null;
  defaultBranch: string;
  headSha: string;
}

function httpStatus(err: unknown): number | null {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

function describeError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

export function createFactoryMergeService(
  db: Db,
  deps?: FactoryMergeServiceDeps,
): FactoryMergeService {
  const client = asMergeClient(deps?.githubClient);
  const now = deps?.now ?? (() => new Date());
  const sleep =
    deps?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const schedule = deps?.schedule ?? scheduleMergeRecheck;
  const reconcile = createReconcileDeliveryService(db, { now });

  async function postSystemComment(issueId: number, bodyMd: string): Promise<void> {
    await db.transaction(async (tx) => {
      await bumpContext(tx, issueId);
      await tx.insert(comments).values({ issueId, authorKind: 'system', bodyMd });
    });
  }

  /** Claim one (pull request, head SHA) merge attempt; null when already taken. */
  async function claimMerge(
    pullRequestId: number,
    headSha: string,
    retryErrors: boolean,
  ): Promise<{ id: number; fresh: boolean } | null> {
    const at = now();
    const table = pullRequestMergeRequests;
    const reclaimable = and(
      eq(table.outcome, 'attempting'),
      lt(table.updatedAt, new Date(at.getTime() - ATTEMPT_STALE_MS)),
    );
    // One statement, so no concurrent wait record can slip in and swallow this
    // trigger. A `no_checks` row is not an attempt: taking it over is fresh.
    const [claimed] = await db
      .insert(table)
      .values({ pullRequestId, headSha, outcome: 'attempting', createdAt: at, updatedAt: at })
      .onConflictDoUpdate({
        target: [table.pullRequestId, table.headSha],
        set: {
          outcome: 'attempting',
          errorClass: null,
          createdAt: sql`case when ${table.outcome} = ${NO_CHECKS_OUTCOME} then excluded.created_at else ${table.createdAt} end`,
          updatedAt: at,
        },
        setWhere: or(
          eq(table.outcome, NO_CHECKS_OUTCOME),
          retryErrors ? or(eq(table.outcome, 'error'), reclaimable) : reclaimable,
        ),
      })
      .returning({ id: table.id, createdAt: table.createdAt });
    return claimed ? { id: claimed.id, fresh: claimed.createdAt.getTime() === at.getTime() } : null;
  }

  async function recordMergeOutcome(
    id: number,
    outcome: 'merged' | 'conflict' | 'error' | 'released',
    errorClass: string | null = null,
  ): Promise<void> {
    if (outcome === 'released') {
      await db.delete(pullRequestMergeRequests).where(eq(pullRequestMergeRequests.id, id));
      return;
    }
    await db
      .update(pullRequestMergeRequests)
      .set({ outcome, errorClass, updatedAt: now() })
      .where(eq(pullRequestMergeRequests.id, id));
  }

  async function readChecks(
    github: FactoryMergeGitHubClient,
    target: PrTarget,
  ): Promise<ChecksSummary> {
    const [runs, combined] = await Promise.all([
      github.listCheckRuns(target.fullName, target.headSha),
      github.getCombinedStatus(target.fullName, target.headSha),
    ]);
    return summarizeChecks(runs, combined);
  }

  async function repairFromConflict(args: {
    orderId: number;
    deliveryId: number;
    issueId: number;
    target: PrTarget;
    workBranch: string;
    unlessReviewRunning?: boolean;
  }): Promise<FactoryMergeOutcome> {
    const branch = args.target.branch ?? args.workBranch;
    const outcome = await db.transaction((tx) =>
      applyFactoryRepairTx(tx, {
        sourceOrderId: args.orderId,
        deliveryId: args.deliveryId,
        kind: 'conflict',
        headSha: args.target.headSha,
        unlessReviewRunning: args.unlessReviewRunning,
        findings: [
          `Rebase \`${branch}\` on \`${args.target.defaultBranch}\` and resolve conflicts; push to the same branch.`,
        ],
        comment: `Merge conflict on ${args.target.headSha.slice(0, 7)} (${args.target.fullName}#${String(args.target.number)}); asked the agent to rebase on ${args.target.defaultBranch}.`,
      }),
    );
    return outcome === 'revised' ? 'repaired' : outcome === 'held' ? 'held' : 'skipped';
  }

  /** True when the pull request is no longer the open head the delivery claims. */
  function isSuperseded(
    info: { state: string; headSha?: string },
    target: PrTarget,
  ): boolean {
    if (info.state !== 'open') return true;
    return info.headSha !== undefined && info.headSha.toLowerCase() !== target.headSha.toLowerCase();
  }

  function mergeabilityUnknown(info: { mergeableState?: string | null }): boolean {
    return info.mergeableState == null || info.mergeableState === 'unknown';
  }

  async function readMergeability(github: FactoryMergeGitHubClient, target: PrTarget) {
    let info = await github.getPullRequest(target.fullName, target.number);
    for (const delay of MERGEABILITY_RETRY_MS) {
      if (isSuperseded(info, target) || !mergeabilityUnknown(info)) break;
      await sleep(delay);
      info = await github.getPullRequest(target.fullName, target.number);
    }
    return info;
  }

  /**
   * The gate holds except that no check passed: leave the merge to a later
   * check trigger or to the owner. A conflicting branch is still repaired,
   * because GitHub runs no `pull_request` workflows on it and waiting for
   * checks would never end.
   */
  async function waitForChecks(
    github: FactoryMergeGitHubClient,
    args: {
      orderId: number;
      deliveryId: number;
      issueId: number;
      workBranch: string;
      targets: PrTarget[];
      recheck: number;
    },
  ): Promise<FactoryMergeOutcome> {
    let outcome: FactoryMergeOutcome = 'skipped';
    let unresolved = false;
    for (const target of args.targets) {
      const info = await readMergeability(github, target);
      if (isSuperseded(info, target)) {
        await clearNoChecksWait(db, target);
        continue;
      }
      if (info.mergeableState === 'dirty') {
        const claim = await claimMerge(target.pullRequestId, target.headSha, false);
        if (claim === null) continue;
        await recordMergeOutcome(claim.id, 'conflict');
        return repairFromConflict({ ...args, target });
      }
      await recordNoChecksWait(db, target, now());
      outcome = 'no_checks';
      if (mergeabilityUnknown(info)) unresolved = true;
    }
    const delay = MERGEABILITY_RECHECK_MS[args.recheck];
    if (unresolved && delay !== undefined) {
      schedule(() => evaluateOrder(args.orderId, { recheck: args.recheck + 1 }), delay);
    }
    return outcome;
  }

  async function mergeTarget(
    github: FactoryMergeGitHubClient,
    args: {
      orderId: number;
      deliveryId: number;
      issueId: number;
      workBranch: string;
      target: PrTarget;
      retryErrors: boolean;
    },
  ): Promise<FactoryMergeOutcome> {
    const { target } = args;
    const info = await github.getPullRequest(target.fullName, target.number);
    // A claimed head that moved after submission makes the delivery stale; the
    // implementer's next submission carries the new head.
    if (isSuperseded(info, target)) return 'skipped';

    const claim = await claimMerge(target.pullRequestId, target.headSha, args.retryErrors);
    if (claim === null) return 'skipped';

    if (info.mergeableState === 'dirty') {
      await recordMergeOutcome(claim.id, 'conflict');
      return repairFromConflict(args);
    }

    try {
      const result = await github.mergePullRequest(target.fullName, target.number, {
        sha: target.headSha,
        method: 'squash',
      });
      if (!result.merged) throw new Error('GitHub did not merge the pull request');
      await recordMergeOutcome(claim.id, 'merged');
      return 'merged';
    } catch (err) {
      const status = httpStatus(err);
      if (status === 503 && err instanceof ApiError) {
        await recordMergeOutcome(claim.id, 'released');
        return 'skipped';
      }
      if (status === 405 || status === 409) {
        const fresh = await github.getPullRequest(target.fullName, target.number).catch(() => null);
        if (fresh?.mergeableState === 'dirty') {
          await recordMergeOutcome(claim.id, 'conflict');
          return repairFromConflict(args);
        }
      }
      const errorClass =
        status === 405
          ? 'not_mergeable'
          : status === 409
            ? 'head_moved'
            : status !== null
              ? `github_${String(status)}`
              : 'network';
      await recordMergeOutcome(claim.id, 'error', errorClass);
      console.error(
        `Auto-merge failed for ${target.fullName}#${String(target.number)} (${errorClass}): ${describeError(err)}`,
      );
      if (claim.fresh) {
        await postSystemComment(
          args.issueId,
          `Auto-merge of ${target.fullName}#${String(target.number)} failed (${errorClass}); trigger a reconcile to retry.`,
        );
      }
      return 'error';
    }
  }

  /** A submitted implement order of a factory project with its open delivered pull requests. */
  async function loadSubmitted(orderId: number) {
    const [row] = await db
      .select({ order: workOrders, issue: issues })
      .from(workOrders)
      .innerJoin(issues, eq(issues.id, workOrders.issueId))
      .where(eq(workOrders.id, orderId))
      .limit(1);
    if (!row || row.order.state !== 'submitted' || row.order.kind !== 'implement') {
      return null;
    }
    const { order, issue } = row;
    const [profile] = await db
      .select()
      .from(projectFactoryProfiles)
      .where(eq(projectFactoryProfiles.projectId, issue.projectId))
      .limit(1);
    if (!profile) return null;

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, order.id))
      .orderBy(desc(deliveries.id))
      .limit(1);
    if (!delivery) return null;
    const artifacts = await db
      .select()
      .from(deliveryArtifacts)
      .where(eq(deliveryArtifacts.deliveryId, delivery.id))
      .orderBy(asc(deliveryArtifacts.id));

    const targetRows = await db
      .select({
        pullRequestId: pullRequests.id,
        number: pullRequests.number,
        state: pullRequests.state,
        branch: pullRequests.branch,
        fullName: repositories.githubFullName,
        defaultBranch: repositories.defaultBranch,
        headSha: deliveryArtifacts.headSha,
      })
      .from(deliveryArtifacts)
      .innerJoin(pullRequests, eq(pullRequests.id, deliveryArtifacts.pullRequestId))
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .where(and(eq(deliveryArtifacts.deliveryId, delivery.id), eq(deliveryArtifacts.kind, 'pr')))
      .orderBy(asc(deliveryArtifacts.id));
    const targets: PrTarget[] = [];
    for (const target of targetRows) {
      if (target.state !== 'open' || target.fullName === null || target.number === null) continue;
      const headSha = target.headSha?.trim() ?? '';
      if (!HEAD_SHA_PATTERN.test(headSha)) continue;
      targets.push({
        pullRequestId: target.pullRequestId,
        fullName: target.fullName,
        number: target.number,
        branch: target.branch,
        defaultBranch: target.defaultBranch,
        headSha: headSha.toLowerCase(),
      });
    }
    if (targets.length === 0) return null;
    return { order, issue, profile, delivery, artifacts, targets };
  }

  async function evaluateOrderUnsafe(
    github: FactoryMergeGitHubClient,
    orderId: number,
    retryErrors: boolean,
    recheck: number,
  ): Promise<FactoryMergeOutcome> {
    const submitted = await loadSubmitted(orderId);
    if (submitted === null) return 'skipped';
    const { order, issue, profile, delivery, artifacts, targets } = submitted;

    const summaries: ChecksSummary[] = [];
    for (const target of targets) {
      const summary = await readChecks(github, target);
      if (summary.state !== 'none') await clearNoChecksWait(db, target);
      summaries.push(summary);
    }

    for (const [index, target] of targets.entries()) {
      const { state, failures } = summaries[index]!;
      if (state !== 'red' || failures.length === 0) continue;
      // A push cancels the older CI run, which then reports failure for a head
      // the pull request has left; there is nothing to repair there.
      const info = await github.getPullRequest(target.fullName, target.number);
      if (isSuperseded(info, target)) continue;
      const names = failures.map((failure) => failure.name).join(', ');
      const outcome = await db.transaction((tx) =>
        applyFactoryRepairTx(tx, {
          sourceOrderId: order.id,
          deliveryId: delivery.id,
          kind: 'ci',
          headSha: target.headSha,
          findings: failures.map((failure) => `${failure.name}: ${failure.detail}`),
          comment: `CI failed on ${target.headSha.slice(0, 7)}: ${truncate(names, 300)}.`,
        }),
      );
      return outcome === 'revised' ? 'repaired' : outcome === 'held' ? 'held' : 'skipped';
    }

    if (!profile.autoMerge) return 'skipped';
    const reviewGate = await loadReviewGateState(db, { order, delivery, artifacts });
    if (!reviewGate.validPass) return 'skipped';
    const verdict = await reconcile.evaluateDelivery(order.id);
    if (!verdict.blockedReasons.every((reason) => MERGE_ONLY_BLOCKED_REASONS.has(reason))) {
      return 'skipped';
    }
    if (summaries.some((summary) => summary.state === 'red')) return 'skipped';
    if (summaries.some((summary) => summary.state === 'pending')) return 'pending';

    const workBranch = issue.workBranch ?? deriveWorkBranch(issue.key, issue.title);
    const unchecked = targets.filter((_, index) => summaries[index]!.state === 'none');
    if (unchecked.length > 0) {
      return waitForChecks(github, {
        orderId: order.id,
        deliveryId: delivery.id,
        issueId: issue.id,
        workBranch,
        targets: unchecked,
        recheck,
      });
    }
    let result: FactoryMergeOutcome = 'skipped';
    for (const target of targets) {
      result = await mergeTarget(github, {
        orderId: order.id,
        deliveryId: delivery.id,
        issueId: issue.id,
        workBranch,
        target,
        retryErrors,
      });
      if (result !== 'merged') break;
    }
    return result;
  }

  async function evaluateOrder(
    orderId: number,
    options?: { retryErrors?: boolean; recheck?: number },
  ): Promise<FactoryMergeOutcome> {
    if (client === null) return 'skipped';
    try {
      return await evaluateOrderUnsafe(
        client,
        orderId,
        options?.retryErrors ?? false,
        options?.recheck ?? 0,
      );
    } catch (err) {
      // An unconfigured App is a normal deployment, not an error.
      if (err instanceof ApiError && err.status === 503) return 'skipped';
      console.error(`Factory merge evaluation failed for order ${String(orderId)}: ${describeError(err)}`);
      return 'error';
    }
  }

  async function repairKnownConflictUnsafe(
    github: FactoryMergeGitHubClient,
    orderId: number,
    recheck: number,
  ): Promise<FactoryMergeOutcome> {
    const submitted = await loadSubmitted(orderId);
    if (submitted === null) return 'skipped';
    const { order, issue, profile, delivery, targets } = submitted;
    // Only where a passed review would lead here anyway: an order that needs no
    // independent review is never merged or conflict-repaired by Taskboard.
    if (!profile.autoMerge || order.snapshot.requiresIndependentReview !== true) return 'skipped';
    const verdict = await reconcile.evaluateDelivery(order.id);
    if (!verdict.blockedReasons.every((reason) => PRE_REVIEW_BLOCKED_REASONS.has(reason))) {
      return 'skipped';
    }

    let unresolved = false;
    for (const target of targets) {
      const info = await readMergeability(github, target);
      if (isSuperseded(info, target)) continue;
      // No merge-request claim: if a review is running and this skips, the
      // path after its verdict must still be able to claim the head.
      if (info.mergeableState === 'dirty') {
        return repairFromConflict({
          orderId: order.id,
          deliveryId: delivery.id,
          issueId: issue.id,
          workBranch: issue.workBranch ?? deriveWorkBranch(issue.key, issue.title),
          target,
          unlessReviewRunning: true,
        });
      }
      if (mergeabilityUnknown(info)) unresolved = true;
    }
    const delay = MERGEABILITY_RECHECK_MS[recheck];
    if (unresolved && delay !== undefined) {
      schedule(() => repairKnownConflict(orderId, recheck + 1), delay);
    }
    return 'skipped';
  }

  async function repairKnownConflict(orderId: number, recheck = 0): Promise<FactoryMergeOutcome> {
    if (client === null) return 'skipped';
    try {
      return await repairKnownConflictUnsafe(client, orderId, recheck);
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) return 'skipped';
      console.error(`Conflict check failed for order ${String(orderId)}: ${describeError(err)}`);
      return 'error';
    }
  }

  async function handleRepositoryMerged(repositoryId: number): Promise<number> {
    if (client === null) return 0;
    try {
      const rows = await db
        .selectDistinct({ orderId: workOrders.id })
        .from(deliveryArtifacts)
        .innerJoin(deliveries, eq(deliveries.id, deliveryArtifacts.deliveryId))
        .innerJoin(workOrders, eq(workOrders.id, deliveries.orderId))
        .innerJoin(issues, eq(issues.id, workOrders.issueId))
        .innerJoin(projectFactoryProfiles, eq(projectFactoryProfiles.projectId, issues.projectId))
        .innerJoin(pullRequests, eq(pullRequests.id, deliveryArtifacts.pullRequestId))
        .where(
          and(
            eq(deliveryArtifacts.repositoryId, repositoryId),
            eq(deliveryArtifacts.kind, 'pr'),
            eq(pullRequests.state, 'open'),
            eq(projectFactoryProfiles.autoMerge, true),
            eq(workOrders.state, 'submitted'),
            eq(workOrders.kind, 'implement'),
          ),
        )
        // The newest submissions are the ones still waiting for their review.
        .orderBy(desc(workOrders.id))
        .limit(MERGE_SWEEP_LIMIT);
      for (const { orderId } of rows) await repairKnownConflict(orderId);
      // Right after a merge GitHub can still report the state from before it.
      if (rows.length > 0) {
        schedule(async () => {
          for (const { orderId } of rows) {
            await repairKnownConflict(orderId, MERGEABILITY_RECHECK_MS.length);
          }
        }, MERGEABILITY_RECHECK_MS[0]!);
      }
      return rows.length;
    } catch (err) {
      console.error(`Conflict check after a merge failed: ${describeError(err)}`);
      return 0;
    }
  }

  async function mergeForReviewRequest(reviewRequestId: number): Promise<FactoryMergeOutcome> {
    if (client === null) return 'skipped';
    try {
      const [row] = await db
        .select({
          state: reviewRequests.state,
          verdict: reviewRequests.verdict,
          orderId: deliveries.orderId,
        })
        .from(reviewRequests)
        .innerJoin(deliveries, eq(deliveries.id, reviewRequests.deliveryId))
        .where(eq(reviewRequests.id, reviewRequestId))
        .limit(1);
      if (!row || row.state !== 'decided' || row.verdict !== 'pass') return 'skipped';
      return await evaluateOrder(row.orderId);
    } catch (err) {
      console.error(`Factory merge after review ${String(reviewRequestId)} failed: ${describeError(err)}`);
      return 'error';
    }
  }

  async function handleHeadChecksReported(args: {
    githubRepoId: number;
    headSha: string;
  }): Promise<number> {
    if (client === null || !HEAD_SHA_PATTERN.test(args.headSha)) return 0;
    try {
      const rows = await db
        .selectDistinct({ orderId: workOrders.id })
        .from(deliveryArtifacts)
        .innerJoin(deliveries, eq(deliveries.id, deliveryArtifacts.deliveryId))
        .innerJoin(workOrders, eq(workOrders.id, deliveries.orderId))
        .innerJoin(repositories, eq(repositories.id, deliveryArtifacts.repositoryId))
        .where(
          and(
            eq(repositories.githubRepoId, args.githubRepoId),
            eq(deliveryArtifacts.kind, 'pr'),
            eq(workOrders.state, 'submitted'),
            eq(workOrders.kind, 'implement'),
            sql`lower(${deliveryArtifacts.headSha}) = ${args.headSha.toLowerCase()}`,
          ),
        )
        .orderBy(asc(workOrders.id))
        .limit(10);
      for (const { orderId } of rows) await evaluateOrder(orderId);
      return rows.length;
    } catch (err) {
      console.error(`Head check handling failed: ${describeError(err)}`);
      return 0;
    }
  }

  async function sweepProject(
    projectId: number,
    limit = MERGE_SWEEP_LIMIT,
  ): Promise<{ scanned: number; merged: number }> {
    if (client === null) return { scanned: 0, merged: 0 };
    const effectiveLimit = Math.max(1, Math.min(limit, MERGE_SWEEP_LIMIT));
    const rows = await db
      .select({ orderId: workOrders.id })
      .from(workOrders)
      .innerJoin(issues, eq(issues.id, workOrders.issueId))
      .where(
        and(
          eq(issues.projectId, projectId),
          eq(workOrders.state, 'submitted'),
          eq(workOrders.kind, 'implement'),
        ),
      )
      .orderBy(asc(workOrders.id))
      .limit(effectiveLimit);
    let merged = 0;
    for (const { orderId } of rows) {
      if ((await evaluateOrder(orderId, { retryErrors: true })) === 'merged') merged += 1;
    }
    return { scanned: rows.length, merged };
  }

  return {
    evaluateOrder,
    mergeForReviewRequest,
    handleHeadChecksReported,
    repairKnownConflict,
    handleRepositoryMerged,
    sweepProject,
  };
}
