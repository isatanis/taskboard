import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  deliveries,
  deliveryArtifacts,
  issuePullRequests,
  issueQuestions,
  issues,
  pullRequestMergeObservations,
  pullRequests,
  projects,
  workOrders,
  repositories,
} from '../db/schema.js';
import { countSubIssues, maybeCompleteParent } from '../lib/subIssues.js';
import { lockIssueRow, lockProjectRow } from './issueTransitions.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import { insertWorkEvent } from './workEvents.js';
import { ApiError } from '../lib/errors.js';
import { parsePullRequestNumber } from './pullRequests.js';
import { transitionIssue } from './issueTransitions.js';
import {
  createAutomationRunContext,
  createAutomationsService,
  type AutomationsService,
} from './automations.js';
import {
  disposeReviewsForSourceOrderTx,
  loadShippability,
  lockWorkOrderContext,
  type LockedOrderContext,
} from './workOrders.js';
import { listIssueSteps } from './issueSteps.js';
import {
  hasEligibleReviewer,
  INDEPENDENT_REVIEW_STALE,
  loadReviewGateState,
  type ReviewGateState,
  type ReviewRecord,
} from './reviews.js';
import { loadNoChecksDeliveryIds } from './mergeWait.js';
import {
  dependencyBlockedReasons,
  loadDuplicateCanonical,
  loadUnmetPredecessors,
} from './issueLinks.js';
import { loadWaitingContext, waitingReason } from './waitingReasons.js';
import type { WaitingReason } from '../../shared/contracts.js';
import {
  autoQueueBlockedReasonText,
  evaluateAutoQueueEligibilityTx,
} from './autoQueue.js';
import { bumpContext } from './workContext.js';
import { createQaService, type QaGitHubClient } from './qa.js';
import {
  ownerKeySchema,
  type ExecutionMode,
  type OnPrMerged,
  type WorkAction,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

export interface ReconcileDeliveryDeps {
  now?: () => Date;
  automations?: AutomationsService;
  githubClient?: Partial<QaGitHubClient> | null;
}

/**
 * The gate verdict for one order's delivery (4B). `blockedReasons`
 * collects every failing gate as a stable code, so callers (the webhook
 * convergence pass, the submission post-commit pass, the explicit
 * admin retry, and the 4C manual-acceptance gate) all read the same
 * facts. Missing or mismatched required-PR evidence appears here and
 * blocks both automatic and manual acceptance of that PR.
 */
export interface ReconcileOutcome {
  orderId: number;
  deliveryId: number | null;
  orderState: string;
  /** The order is in `accepted` after this call. */
  accepted: boolean;
  /** This call performed the auto-acceptance transition. */
  autoAccepted: boolean;
  requiredPrCount: number;
  verifiedRequiredPrCount: number;
  blockedReasons: string[];
}

export interface ReconcileProjectResult {
  scanned: number;
  accepted: number;
  /**
   * Resumable continuation (I7): the last scanned order id when more
   * submitted orders remain after this page, else `null`. Pass it
   * back as `afterOrderId` to continue the ascending-id scan; omit
   * the cursor to restart from the lowest submitted order.
   */
  nextCursor: number | null;
}

/**
 * Reasons that block automatic acceptance but are exactly what manual
 * owner acceptance exists to satisfy: the owner *is* the human review,
 * a `review`/`none` merge policy means "wait for the owner", a
 * non-implement order has no PR requirement, and a QA check left
 * `unknown` is for the owner to read. Every other reason —
 * above all `required_pr_unverified`, `checks_not_passing`,
 * `missing_artifact`, `open_decision`, `scope_changed` — is missing
 * or mismatched evidence and blocks manual acceptance too; the remedy
 * is revision with feedback, never an override.
 */
export const AUTO_ACCEPT_ONLY_REASONS: ReadonlySet<string> = new Set([
  'human_review_required',
  'policy_not_done',
  'not_implement',
  'no_required_pr',
  'qa_unobserved',
]);

export function manualAcceptBlockedReasons(blockedReasons: readonly string[]): string[] {
  return blockedReasons.filter((reason) => !AUTO_ACCEPT_ONLY_REASONS.has(reason));
}

export interface EvaluateDeliveryOutcome extends ReconcileOutcome {
  acceptBlockedReasons: string[];
}

export interface AcceptDeliveryResult {
  orderId: number;
  deliveryId: number;
  orderState: string;
  issueStatus: string;
}

export interface WorkIssueView {
  issue: typeof issues.$inferSelect & { executionMode: ExecutionMode };
  project: {
    id: number;
    keyPrefix: string;
    executionMode: ExecutionMode;
    onPrMerged: OnPrMerged;
  };
  currentOrder: typeof workOrders.$inferSelect | null;
  lastRun: typeof agentRuns.$inferSelect | null;
  delivery: (typeof deliveries.$inferSelect & {
    artifacts: (typeof deliveryArtifacts.$inferSelect)[];
  }) | null;
  openQuestion: typeof issueQuestions.$inferSelect | null;
  blockedReasons: string[];
  acceptBlockedReasons: string[];
  /** Why auto-merge is waiting when only the merge evidence is missing. */
  mergeWaitReason: 'no_checks' | null;
  availableActions: WorkAction[];
  children: Array<{ id: number; key: string; title: string; status: string }>;
  subIssueCounts: ReturnType<typeof countSubIssues>;
  /** Independent review of the delivery under review (7C), if any. */
  independentReview: ReviewRecord | null;
  /** Gate unmet and no eligible independent reviewer registered (7C). */
  independentReviewManualRequired: boolean;
  mergedPullRequests: string[];
  markedShipped: boolean;
  queueBlockedReason: string | null;
  waiting: WaitingReason | null;
  steps: import('../../shared/contracts.js').WorkIssueStep[];
  canRequestFullQa: boolean;
}

export interface ReconcileDeliveryService {
  /**
   * Load and lock the current order and its delivery, recheck every
   * gate, and auto-accept when — and only when — all of them pass:
   * implement order in `submitted`, immutable scope unchanged, no open
   * decision, human review not required, effective merge policy
   * `done`, all declared checks passing, every required artifact
   * present, and every required PR verified against a webhook merge
   * observation matching the artifact's immutable head SHA.
   * Idempotent: an already-accepted order returns `accepted` with no
   * writes; any other non-submitted order is a no-op pending verdict.
   */
  reconcileDelivery(orderId: number): Promise<ReconcileOutcome>;
  /**
   * Reconcile every submitted order associated with a merged pull
   * request — classification-linked issues and explicit artifact
   * bindings alike — in ascending order id. Callers must invoke this
   * after the webhook apply transaction has committed, never while
   * holding the pull-request lock (reconciliation takes project-first
   * lifecycle locks). Returns how many orders were reconciled.
   */
  reconcileSubmittedForPullRequest(pullRequestId: number): Promise<number>;
  /**
   * Explicit admin retry (4B): reconcile the submitted orders of one
   * project, bounded per call. Converges deliveries whose original
   * reconciliation pass was interrupted after their facts committed.
   * The scan is resumable (I7): `afterOrderId` resumes strictly after
   * that order id in stable ascending-id order, and the result's
   * `nextCursor` continues it — a blocked head of 25 can no longer
   * starve every later submitted order from the admin retry.
   */
  reconcileProject(
    projectId: number,
    limit?: number,
    afterOrderId?: number | null,
  ): Promise<ReconcileProjectResult>;
  /** Read-only gate verdict for one order (auto + manual reasons). */
  evaluateDelivery(orderId: number): Promise<EvaluateDeliveryOutcome>;
  /**
   * Manual owner acceptance (4C): the same blocked-reasons gate minus
   * the auto-only reasons. Incomplete evidence is refused (409) — it
   * needs revision, not an override. Receipted per owner/request.
   */
  acceptDelivery(input: {
    orderId: number;
    ownerKey: string;
    requestId: string;
    expectedDeliveryId: number;
  }): Promise<AcceptDeliveryResult>;
  /** Owner issue view for the 4C controls (read-only). */
  getIssueWork(issueId: number): Promise<WorkIssueView>;
}

/** Small-batch bound for the explicit admin reconciliation retry. */
export const RECONCILE_BATCH_LIMIT = 25;

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;

const POLICY_RANK: Record<OnPrMerged, number> = { none: 0, review: 1, done: 2 };

/**
 * Effective merge policy for auto-acceptance: the more restrictive of
 * the approved snapshot policy and the project's current policy. A
 * later project change may therefore tighten (done → review/none
 * blocks) but never silently relax what was approved (review → done
 * does not enable auto-acceptance for an order approved under review).
 * Snapshots written before the policy was captured fall back to the
 * current project policy as their approved value.
 */
function effectivePolicy(snapshot: WorkOrderSnapshot, current: OnPrMerged): OnPrMerged {
  const approved = snapshot.onPrMerged ?? current;
  return POLICY_RANK[approved] <= POLICY_RANK[current] ? approved : current;
}

type DeliveryRow = typeof deliveries.$inferSelect;
type ArtifactRow = typeof deliveryArtifacts.$inferSelect;

export function createReconcileDeliveryService(
  db: Db,
  deps?: ReconcileDeliveryDeps,
): ReconcileDeliveryService {
  const now = deps?.now ?? (() => new Date());
  const automations = deps?.automations ?? createAutomationsService(db);
  const qa = createQaService(db, { now, githubClient: deps?.githubClient ?? null });

  // Idempotent and best-effort: QA setup must never undo an acceptance, and
  // the next reconcile pass or redelivery retries it.
  async function queueQaAfterAcceptance(orderId: number): Promise<void> {
    try {
      await qa.createForAcceptedOrder(orderId);
    } catch (err) {
      console.error('QA creation failed', err);
    }
  }

  /**
   * Verify one required `pr` artifact against the webhook merge
   * observation. Identity is repository + pull-request number parsed
   * from the artifact value (never its title); the observation's
   * `pull_request.head.sha` must equal the artifact's claimed
   * `headSha` case-insensitively (merge commit SHAs are never
   * compared). Provenance must be an explicit artifact binding
   * (the delivery's own `pullRequestId`) or a classification link
   * (a `pr_merged` activity recorded for this issue + PR when the
   * webhook classified it transition-eligible — branch key or
   * closing reference). A manual link alone and a plain mention
   * record neither, so neither certifies.
   */
  async function isRequiredPrVerified(
    executor: Executor,
    ctx: LockedOrderContext,
    role: WorkOrderSnapshot['requiredArtifactRoles'][number],
    artifact: ArtifactRow | undefined,
  ): Promise<boolean> {
    if (!artifact) return false;
    if (role.repositoryId !== undefined && artifact.repositoryId !== role.repositoryId) {
      return false;
    }
    if (artifact.repositoryId === null || artifact.headSha === null) return false;
    const headSha = artifact.headSha.trim();
    if (!HEAD_SHA_PATTERN.test(headSha)) return false;
    const number = parsePullRequestNumber(artifact.value);
    if (number === null || number < 1) return false;

    const [candidate] = await executor
      .select()
      .from(pullRequests)
      .where(
        and(
          eq(pullRequests.repositoryId, artifact.repositoryId),
          eq(pullRequests.number, number),
        ),
      )
      .limit(1);
    if (!candidate) return false;
    // The explicit binding, when present, must agree with the
    // artifact's repository + number identity — a binding pointing at
    // a different PR cannot certify this role.
    const explicit = artifact.pullRequestId !== null;
    if (explicit && artifact.pullRequestId !== candidate.id) return false;

    const [observation] = await executor
      .select()
      .from(pullRequestMergeObservations)
      .where(eq(pullRequestMergeObservations.pullRequestId, candidate.id))
      .limit(1);
    if (!observation) return false;
    if (observation.headSha.toLowerCase() !== headSha.toLowerCase()) return false;

    if (explicit) return true;

    // Classification path: the issue is linked to this PR and a
    // `pr_merged` activity proves the webhook recorded the merge as
    // transition-eligible for this issue (branch/closing reference).
    const [link] = await executor
      .select({ issueId: issuePullRequests.issueId })
      .from(issuePullRequests)
      .where(
        and(
          eq(issuePullRequests.issueId, ctx.issue.id),
          eq(issuePullRequests.pullRequestId, candidate.id),
        ),
      )
      .limit(1);
    if (!link) return false;
    const [classified] = await executor
      .select({ id: activities.id })
      .from(activities)
      .where(
        and(
          eq(activities.issueId, ctx.issue.id),
          eq(activities.kind, 'pr_merged'),
          sql`${activities.payload}->>'pullRequestId' = ${String(candidate.id)}`,
        ),
      )
      .limit(1);
    return classified !== undefined;
  }

  interface Evaluation {
    outcome: ReconcileOutcome;
    delivery: DeliveryRow | null;
    shouldAccept: boolean;
  }

  /**
   * Evaluate every gate against locked rows. Purely read-only — the
   * caller performs the acceptance writes when `shouldAccept` holds,
   * still inside the same transaction.
   */
  async function evaluate(
    executor: Executor,
    ctx: LockedOrderContext,
  ): Promise<Evaluation> {
    const { issue, order, project } = ctx;
    const snapshot = order.snapshot;
    const blockedReasons: string[] = [];

    const [delivery] = await executor
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, order.id))
      .orderBy(desc(deliveries.id))
      .limit(1);
    const artifacts: ArtifactRow[] = delivery
      ? await executor
          .select()
          .from(deliveryArtifacts)
          .where(eq(deliveryArtifacts.deliveryId, delivery.id))
          .orderBy(asc(deliveryArtifacts.id))
      : [];
    const artifactByRole = new Map(artifacts.map((a) => [a.role, a]));

    // Required-PR verification is computed even for terminal orders so
    // the verdict always reports the evidence facts; acceptance itself
    // additionally requires the submitted state below.
    const requiredPrRoles = snapshot.requiredArtifactRoles.filter((r) => r.kind === 'pr');
    let verifiedRequiredPrCount = 0;
    for (const role of requiredPrRoles) {
      if (await isRequiredPrVerified(executor, ctx, role, artifactByRole.get(role.role))) {
        verifiedRequiredPrCount += 1;
      }
    }

    const base: Omit<ReconcileOutcome, 'blockedReasons' | 'accepted' | 'autoAccepted'> = {
      orderId: order.id,
      deliveryId: delivery?.id ?? null,
      orderState: order.state,
      requiredPrCount: requiredPrRoles.length,
      verifiedRequiredPrCount,
    };

    if (order.state === 'accepted') {
      return {
        outcome: { ...base, accepted: true, autoAccepted: false, blockedReasons: [] },
        delivery: delivery ?? null,
        shouldAccept: false,
      };
    }
    if (order.state !== 'submitted') {
      return {
        outcome: {
          ...base,
          accepted: false,
          autoAccepted: false,
          blockedReasons: ['order_not_submitted'],
        },
        delivery: delivery ?? null,
        shouldAccept: false,
      };
    }

    if (!delivery) blockedReasons.push('no_delivery');
    // Execution-mode recheck (4C carry-forward): acceptance — automatic
    // or manual — is a managed-family act. A project that is somehow
    // back in legacy mode (or was never switched) must not accept
    // managed deliveries; the order needs a human mode decision first.
    // `paused` stays acceptable: pausing stops admission, and draining
    // already-verified evidence is exactly what a pause is for.
    if (project.executionMode === 'legacy') blockedReasons.push('project_not_managed');
    if (order.kind !== 'implement' && order.kind !== 'research' && order.kind !== 'qa') {
      blockedReasons.push('not_implement');
    }
    // Refinement deliveries are proposals, not implementation
    // evidence (7B): acceptance — automatic or manual — is never the
    // finishing act; applying or rejecting the proposal is. This
    // reason is deliberately absent from AUTO_ACCEPT_ONLY_REASONS so
    // manual acceptance refuses too.
    if (order.kind === 'refine') blockedReasons.push('refinement_proposal');
    // Immutable scope: the order, the delivery, and the issue must all
    // still describe the same approved scope revision.
    if (
      order.scopeVersion !== issue.scopeVersion ||
      (delivery !== null && delivery.scopeVersion !== order.scopeVersion)
    ) {
      blockedReasons.push('scope_changed');
    }
    const [openQuestion] = await executor
      .select({ id: issueQuestions.id })
      .from(issueQuestions)
      .where(
        and(
          eq(issueQuestions.issueId, issue.id),
          eq(issueQuestions.status, 'open'),
        ),
      )
      .for('update')
      .limit(1);
    if (openQuestion) blockedReasons.push('open_decision');
    // Dependency recheck at acceptance (5A): a prerequisite reopened
    // after acquisition holds the order in the issues service, but this
    // gate is the race guard for every other path — auto-acceptance and
    // manual acceptance both refuse while a predecessor is not done.
    for (const reason of await dependencyBlockedReasons(executor, issue.id)) {
      blockedReasons.push(reason);
    }
    if (snapshot.requiresHumanReview) blockedReasons.push('human_review_required');
    if (
      snapshot.requiresHumanReview &&
      effectivePolicy(snapshot, project.onPrMerged) !== 'done'
    ) {
      blockedReasons.push('policy_not_done');
    }
    if (issue.status !== 'review') blockedReasons.push('issue_not_in_review');

    // Independent-review gate (7C): a snapshotted preapproval — or an
    // owner-requested review — must be met by a passing verdict bound
    // to the exact current revision digest before either acceptance
    // path completes. Deliberately absent from
    // AUTO_ACCEPT_ONLY_REASONS: manual owner acceptance is blocked
    // too, and a pass meets ONLY this gate (verified-PR, human-review
    // and every other 4B/4C reason above/below still apply).
    const reviewGate = await loadReviewGateState(executor, { order, delivery, artifacts });
    if (reviewGate.blockedReason !== null) blockedReasons.push(reviewGate.blockedReason);

    // Declared checks are agent-reported evidence (never independent
    // CI), but auto-acceptance still requires every approved criterion
    // present with a passing result.
    if (delivery) {
      const expected = new Map(snapshot.criteria.map((c) => [c.id, c]));
      const seen = new Set<string>();
      let checksPass = delivery.checks.length === expected.size;
      if (checksPass) {
        for (const check of delivery.checks) {
          if (!expected.has(check.criterionId) || seen.has(check.criterionId)) {
            checksPass = false;
            break;
          }
          seen.add(check.criterionId);
          // A QA check that fails is a finding (reported as a follow-up),
          // not missing evidence: the report only has to be complete.
          if (check.result !== 'pass' && order.kind !== 'qa') checksPass = false;
        }
        if (seen.size !== expected.size) checksPass = false;
      }
      if (!checksPass) blockedReasons.push('checks_not_passing');
      // QA could not observe something: nothing failed, but closing it
      // unread would read as verified, so the owner accepts it.
      if (order.kind === 'qa' && delivery.checks.some((c) => c.result === 'unknown')) {
        blockedReasons.push('qa_unobserved');
      }
    }

    let artifactsPresent = true;
    for (const role of snapshot.requiredArtifactRoles) {
      const artifact = artifactByRole.get(role.role);
      if (!artifact || artifact.kind !== role.kind) artifactsPresent = false;
    }
    if (!artifactsPresent) blockedReasons.push('missing_artifact');

    // Research deliveries carry a report, not a pull request. Implement
    // orders still require at least one verified PR role.
    if (requiredPrRoles.length === 0) {
      if (order.kind !== 'research' && order.kind !== 'qa') blockedReasons.push('no_required_pr');
    } else if (verifiedRequiredPrCount !== requiredPrRoles.length) {
      blockedReasons.push('required_pr_unverified');
    }

    return {
      outcome: {
        ...base,
        accepted: false,
        autoAccepted: false,
        blockedReasons,
      },
      delivery: delivery ?? null,
      shouldAccept: blockedReasons.length === 0 && delivery !== null,
    };
  }

  async function reconcileDelivery(orderId: number): Promise<ReconcileOutcome> {
    let acceptedIssueId: number | undefined;
    const outcome = await db.transaction(async (tx) => {
      // Project → issue → order locks, then re-read everything under
      // them: this serializes against submission (which locks the same
      // chain) and against late associations, on both the webhook and
      // submission paths (each calls this after its own commit).
      const ctx = await lockWorkOrderContext(tx, orderId);
      const at = now();
      const evaluation = await evaluate(tx, ctx);
      if (!evaluation.shouldAccept || evaluation.delivery === null) {
        return evaluation.outcome;
      }
      const delivery = evaluation.delivery;
      // Acceptance is context-visible: advance the version like
      // submission does, then project the issue through the shared
      // transition helper (lease stamps cleared, same activity shape).
      await bumpContext(tx, ctx.issue.id);
      await transitionIssue(tx, ctx.issue, {
        actor: { kind: null },
        cause: 'work_order',
        toStatus: 'done',
        at,
        statusPayloadExtra: {
          workOrderId: ctx.order.id,
          deliveryId: delivery.id,
          managedAutoAccept: true,
        },
      });
      await maybeCompleteParent(tx, ctx.issue.parentId);
      await tx
        .update(workOrders)
        .set({ state: 'accepted', acceptedAt: at, endedAt: at, retryAt: null, holdReason: null })
        .where(eq(workOrders.id, ctx.order.id));
      await insertWorkEvent(tx, {
        issueId: ctx.issue.id,
        orderId: ctx.order.id,
        runId: delivery.runId,
        kind: 'order_accepted',
        at,
        actorKind: 'system',
        reason: 'auto',
        fromState: 'submitted',
        toState: 'accepted',
      });
      await disposeReviewsForSourceOrderTx(tx, {
        sourceOrderId: ctx.order.id,
        at,
        actorKind: 'system',
        reason: 'source_accepted',
      });
      acceptedIssueId = ctx.issue.id;
      return {
        ...evaluation.outcome,
        orderState: 'accepted',
        accepted: true,
        autoAccepted: true,
        blockedReasons: [],
      };
    });

    // Post-commit rule hook, once per acceptance (mirrors submission):
    // a managed rule may only add labels/set priority/post notes, so
    // this can never bypass the gates above. Failures are logged — the
    // acceptance is committed and redelivery is a safe no-op.
    if (acceptedIssueId !== undefined) {
      try {
        await automations.runForEvent(
          { type: 'status_changed', issueId: acceptedIssueId, from: 'review', to: 'done' },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
    if (outcome.accepted) await queueQaAfterAcceptance(orderId);
    return outcome;
  }

  async function reconcileSubmittedForPullRequest(
    pullRequestId: number,
  ): Promise<number> {
    // Classification-linked submitted orders.
    const linked = await db
      .select({ orderId: workOrders.id })
      .from(issuePullRequests)
      .innerJoin(workOrders, eq(workOrders.issueId, issuePullRequests.issueId))
      .where(
        and(
          eq(issuePullRequests.pullRequestId, pullRequestId),
          eq(workOrders.state, 'submitted'),
        ),
      )
      .orderBy(asc(workOrders.id));
    // Explicitly artifact-bound submitted orders (the delivery claimed
    // this PR even if the webhook mention was plain or absent).
    const bound = await db
      .select({ orderId: workOrders.id })
      .from(deliveryArtifacts)
      .innerJoin(deliveries, eq(deliveryArtifacts.deliveryId, deliveries.id))
      .innerJoin(workOrders, eq(workOrders.id, deliveries.orderId))
      .where(
        and(
          eq(deliveryArtifacts.pullRequestId, pullRequestId),
          eq(workOrders.state, 'submitted'),
        ),
      )
      .orderBy(asc(workOrders.id));

    const orderIds = [...new Set([...linked, ...bound].map((r) => r.orderId))].sort(
      (a, b) => a - b,
    );
    let reconciled = 0;
    for (const orderId of orderIds) {
      try {
        await reconcileDelivery(orderId);
        reconciled += 1;
      } catch (err) {
        // One order's failure (e.g. deleted mid-pass) must not block
        // the others; the observation stays committed and an explicit
        // retry or redelivery converges it.
        console.error(`Delivery reconciliation failed for order ${orderId}`, err);
      }
    }
    return reconciled;
  }

  async function reconcileProject(
    projectId: number,
    limit = RECONCILE_BATCH_LIMIT,
    afterOrderId?: number | null,
  ): Promise<ReconcileProjectResult> {
    if (!Number.isInteger(projectId) || projectId < 1) {
      throw new ApiError(400, 'Project id must be a positive integer', 'INVALID_RESULT');
    }
    if (
      afterOrderId !== undefined &&
      afterOrderId !== null &&
      (!Number.isInteger(afterOrderId) || afterOrderId < 1)
    ) {
      throw new ApiError(400, 'After order id must be a positive integer', 'INVALID_RESULT');
    }
    const effectiveLimit = Math.max(1, Math.min(limit, RECONCILE_BATCH_LIMIT));
    const conditions = [eq(issues.projectId, projectId), eq(workOrders.state, 'submitted')];
    if (afterOrderId !== undefined && afterOrderId !== null) {
      conditions.push(gt(workOrders.id, afterOrderId));
    }
    // One extra row proves whether a continuation exists without a
    // second count query; the returned cursor is the last SCANNED id,
    // so accepted orders leaving `submitted` mid-scan can never skip
    // or repeat a page (ids only move forward).
    const rows = await db
      .select({ orderId: workOrders.id })
      .from(workOrders)
      .innerJoin(issues, eq(issues.id, workOrders.issueId))
      .where(and(...conditions))
      .orderBy(asc(workOrders.id))
      .limit(effectiveLimit + 1);
    const hasMore = rows.length > effectiveLimit;
    const page = hasMore ? rows.slice(0, effectiveLimit) : rows;
    let accepted = 0;
    for (const row of page) {
      const outcome = await reconcileDelivery(row.orderId);
      if (outcome.autoAccepted) accepted += 1;
    }
    return {
      scanned: page.length,
      accepted,
      nextCursor: hasMore ? (page[page.length - 1]?.orderId ?? null) : null,
    };
  }

  async function evaluateDelivery(orderId: number): Promise<EvaluateDeliveryOutcome> {
    return db.transaction(async (tx) => {
      const ctx = await lockWorkOrderContext(tx, orderId);
      const evaluation = await evaluate(tx, ctx);
      return {
        ...evaluation.outcome,
        acceptBlockedReasons: manualAcceptBlockedReasons(
          evaluation.outcome.blockedReasons,
        ),
      };
    });
  }

  function assertHumanOwner(ownerKey: string): void {
    const parsed = ownerKeySchema.safeParse(ownerKey);
    if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
    if (!parsed.data.startsWith('user:')) {
      throw new ApiError(403, 'Delivery acceptance requires a human user');
    }
  }

  async function loadAcceptedDelivery(
    executor: ReceiptExecutor,
    resultRef: string,
  ): Promise<AcceptDeliveryResult> {
    const match = /^work_order:([1-9][0-9]*)$/.exec(resultRef);
    if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a work order reference`);
    const orderId = Number(match[1]);
    const [order] = await executor
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, orderId))
      .limit(1);
    if (!order) throw new ApiError(409, 'Recorded work order no longer exists');
    const [delivery] = await executor
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, orderId))
      .orderBy(desc(deliveries.id))
      .limit(1);
    if (!delivery) throw new ApiError(409, 'Recorded acceptance has no delivery');
    return {
      orderId,
      deliveryId: delivery.id,
      orderState: order.state,
      issueStatus: 'done',
    };
  }

  /**
   * Manual owner acceptance (4C). The order must be the current
   * submitted order, the expected delivery must be the delivery under
   * review, and every evidence gate from `evaluate` must pass once
   * the auto-only reasons (human review, merge policy, kind, missing
   * PR requirement) are removed — the owner personally supplies those
   * four. Missing or mismatched required-PR evidence
   * (`required_pr_unverified`), failing checks, missing artifacts,
   * open decisions and scope drift still refuse with 409 naming the
   * reasons; the fix is `revise`, never an override. Receipted: a
   * replay returns the recorded acceptance without a second
   * transition or automation pass.
   */
  async function acceptDelivery(input: {
    orderId: number;
    ownerKey: string;
    requestId: string;
    expectedDeliveryId: number;
  }): Promise<AcceptDeliveryResult> {
    assertHumanOwner(input.ownerKey);
    let acceptedIssueId: number | undefined;
    const outcome = await withReceipt(
      db,
      {
        ownerKey: input.ownerKey,
        operation: 'accept_delivery',
        requestId: input.requestId,
        input: { orderId: input.orderId, expectedDeliveryId: input.expectedDeliveryId },
      },
      async (tx) => {
        const ctx = await lockWorkOrderContext(tx, input.orderId);
        // A review verdict is a recorded fact, never source acceptance
        // (7C): the review order itself can only be finished by the
        // source's acceptance gates, never accepted as implementation.
        if (ctx.order.kind === 'review') {
          throw new ApiError(
            409,
            `Work order ${input.orderId} is an independent review order; its verdict is recorded as a fact and is never accepted as implementation — accept the source delivery instead`,
          );
        }
        if (ctx.order.kind === 'refine') {
          throw new ApiError(
            409,
            `Work order ${input.orderId} is a refinement order; its proposal is finished by preview/edit/apply/reject, not by delivery acceptance`,
          );
        }
        const evaluation = await evaluate(tx, ctx);
        if (ctx.order.state === 'accepted') {
          throw new ApiError(
            409,
            `Work order ${input.orderId} is already accepted; an eligible acceptance cannot be performed twice`,
          );
        }
        if (ctx.order.state !== 'submitted') {
          throw new ApiError(
            409,
            `Work order ${input.orderId} is ${ctx.order.state}; only a submitted delivery can be accepted`,
          );
        }
        const deliveryRow = evaluation.delivery;
        if (!deliveryRow || deliveryRow.id !== input.expectedDeliveryId) {
          throw new ApiError(
            409,
            `Delivery ${input.expectedDeliveryId} is not the current delivery of work order ${input.orderId}; re-read the issue before accepting`,
          );
        }
        const acceptBlocked = manualAcceptBlockedReasons(evaluation.outcome.blockedReasons);
        if (acceptBlocked.length > 0) {
          throw new ApiError(
            409,
            `Delivery cannot be accepted yet (${acceptBlocked.join(', ')}); revise the order with feedback instead of overriding incomplete evidence`,
          );
        }
        const at = now();
        await bumpContext(tx, ctx.issue.id);
        await transitionIssue(tx, ctx.issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'done',
          at,
          statusPayloadExtra: {
            workOrderId: ctx.order.id,
            deliveryId: deliveryRow.id,
            managedAccept: true,
          },
        });
        await maybeCompleteParent(tx, ctx.issue.parentId);
        await tx
          .update(workOrders)
          .set({ state: 'accepted', acceptedAt: at, endedAt: at, retryAt: null, holdReason: null })
          .where(eq(workOrders.id, ctx.order.id));
        await insertWorkEvent(tx, {
          issueId: ctx.issue.id,
          orderId: ctx.order.id,
          runId: deliveryRow.runId,
          kind: 'order_accepted',
          at,
          actorKind: 'user',
          reason: 'manual',
          fromState: 'submitted',
          toState: 'accepted',
        });
        await disposeReviewsForSourceOrderTx(tx, {
          sourceOrderId: ctx.order.id,
          at,
          actorKind: 'user',
          reason: 'source_accepted',
        });
        acceptedIssueId = ctx.issue.id;
        return {
          resultRef: `work_order:${ctx.order.id}`,
          value: {
            orderId: ctx.order.id,
            deliveryId: deliveryRow.id,
            orderState: 'accepted',
            issueStatus: 'done',
          } satisfies AcceptDeliveryResult,
        };
      },
      loadAcceptedDelivery,
    );

    if (!outcome.replayed && acceptedIssueId !== undefined) {
      try {
        await automations.runForEvent(
          { type: 'status_changed', issueId: acceptedIssueId, from: 'review', to: 'done' },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
    await queueQaAfterAcceptance(input.orderId);
    return outcome.value;
  }

  /**
   * Owner issue view (4C): current order + scope, last run, delivery
   * under review, gate verdicts and available actions. Read-only —
   * locks are taken only to serialize the snapshot against lifecycle
   * writers; nothing here launches, expires or accepts work.
   */
  async function getIssueWork(issueId: number): Promise<WorkIssueView> {
    return db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1);
      if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);
      await lockProjectRow(tx, peek.projectId);
      const issue = await lockIssueRow(tx, issueId);
      const [projectRow] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, peek.projectId))
        .limit(1);
      if (!projectRow) throw new ApiError(404, `Project ${peek.projectId} not found`);
      const executionMode = projectRow.executionMode as ExecutionMode;
      const managedFamily = executionMode !== 'legacy';

      const orders = await tx
        .select()
        .from(workOrders)
        .where(eq(workOrders.issueId, issueId))
        .orderBy(desc(workOrders.id));
      const endedStates = ['accepted', 'superseded', 'cancelled'];
      const liveOrder = orders.find((o) => !endedStates.includes(o.state)) ?? null;
      const currentOrder = liveOrder ?? orders[0] ?? null;

      let lastRun: typeof agentRuns.$inferSelect | null = null;
      let delivery:
        | (typeof deliveries.$inferSelect & {
            artifacts: (typeof deliveryArtifacts.$inferSelect)[];
          })
        | null = null;
      if (currentOrder) {
        const [run] = await tx
          .select()
          .from(agentRuns)
          .where(eq(agentRuns.orderId, currentOrder.id))
          .orderBy(desc(agentRuns.attempt), desc(agentRuns.id))
          .limit(1);
        lastRun = run ?? null;
        const [deliveryRow] = await tx
          .select()
          .from(deliveries)
          .where(eq(deliveries.orderId, currentOrder.id))
          .orderBy(desc(deliveries.id))
          .limit(1);
        if (deliveryRow) {
          const artifacts = await tx
            .select()
            .from(deliveryArtifacts)
            .where(eq(deliveryArtifacts.deliveryId, deliveryRow.id))
            .orderBy(asc(deliveryArtifacts.id));
          delivery = { ...deliveryRow, artifacts };
        }
      }

      const [openQuestionRow] = await tx
        .select()
        .from(issueQuestions)
        .where(
          and(eq(issueQuestions.issueId, issueId), eq(issueQuestions.status, 'open')),
        )
        .limit(1);

      const childRows = await tx
        .select({ id: issues.id, key: issues.key, title: issues.title, status: issues.status })
        .from(issues)
        .where(eq(issues.parentId, issueId))
        .orderBy(asc(issues.id));
      const subIssueCounts = countSubIssues(childRows.map((c) => c.status));

      // Independent review of the delivery under review (7C): the
      // request bound to the current revision (or the latest for this
      // delivery when the revision moved), plus whether the unmet
      // gate currently has no eligible independent reviewer — shown
      // as a manual review requirement, never a lowered policy.
      let independentReview: ReviewRecord | null = null;
      let independentReviewManualRequired = false;
      let reviewGate: ReviewGateState | null = null;
      if (currentOrder && delivery) {
        reviewGate = await loadReviewGateState(tx, {
          order: currentOrder,
          delivery,
          artifacts: delivery.artifacts,
        });
        if (reviewGate.record !== null) {
          const [reviewIssueRow] = await tx
            .select({ key: issues.key })
            .from(issues)
            .where(eq(issues.id, reviewGate.record.reviewIssueId))
            .limit(1);
          independentReview = {
            ...reviewGate.record,
            sourceKey: issue.key,
            reviewKey: reviewIssueRow?.key ?? '',
          };
        }
        // Ended orders have no gate left to satisfy.
        if (liveOrder && reviewGate.blockedReason !== null) {
          let eligible = false;
          const record = reviewGate.record;
          if (record !== null && record.reviewOrderId !== null) {
            const [reviewOrder] = await tx
              .select({ snapshot: workOrders.snapshot })
              .from(workOrders)
              .where(eq(workOrders.id, record.reviewOrderId))
              .limit(1);
            if (reviewOrder) {
              eligible = await hasEligibleReviewer(tx, {
                projectId: projectRow.id,
                allowedRepositoryIds: reviewOrder.snapshot.allowedRepositoryIds ?? [],
                modelPolicy: reviewOrder.snapshot.modelPolicy,
                implementerAgentId: record.implementerAgentId,
                implementerTokenId: record.implementerTokenId,
              });
            }
          }
          // A non-pass verdict on this revision is the owner's to answer;
          // it does not mean nobody could review.
          const answered =
            record?.state === 'decided' &&
            record.verdict !== 'pass' &&
            reviewGate.blockedReason !== INDEPENDENT_REVIEW_STALE;
          independentReviewManualRequired =
            !answered && !(record !== null && record.state === 'pending' && eligible);
        }
      }

      let blockedReasons: string[] = [];
      let acceptBlockedReasons: string[] = [];
      if (currentOrder && liveOrder && liveOrder.state === 'submitted') {
        const ctx: LockedOrderContext = {
          issue,
          order: liveOrder,
          project: projectRow,
        };
        const evaluation = await evaluate(tx, ctx);
        blockedReasons = evaluation.outcome.blockedReasons;
        acceptBlockedReasons = manualAcceptBlockedReasons(blockedReasons);
      }

      const mergeWaitReason: 'no_checks' | null =
        delivery &&
        acceptBlockedReasons.length === 1 &&
        acceptBlockedReasons[0] === 'required_pr_unverified' &&
        (await loadNoChecksDeliveryIds(tx, [delivery.id])).has(delivery.id)
          ? 'no_checks'
          : null;

      const actions: WorkAction[] = [];
      if (managedFamily) {
        const hasOpenQuestion = openQuestionRow !== undefined;
        if (
          !liveOrder &&
          (issue.status === 'backlog' || issue.status === 'todo') &&
          childRows.length === 0 &&
          !hasOpenQuestion
        ) {
          actions.push('approve');
        }
        if (liveOrder) {
          if (liveOrder.state !== 'submitted') actions.push('stop');
          actions.push('cancel', 'supersede');
          const factoryHold =
            liveOrder.state === 'held' &&
            (liveOrder.holdReason === 'factory_cycle_cap' ||
              liveOrder.holdReason === 'factory_review_inconclusive');
          if (
            (liveOrder.state === 'held' || liveOrder.state === 'retry_wait') &&
            !hasOpenQuestion &&
            !factoryHold &&
            // `retry` refuses this hold, so it must not be offered.
            liveOrder.holdReason !== 'prerequisite_reopened'
          ) {
            actions.push('retry');
          }
          // Refinement proposals are finished through the proposal
          // surface (preview/apply/reject), never accept/revise (7B).
          // Review orders likewise never accept/revise (7C); their
          // source offers request/cancel of the independent review.
          if (
            (liveOrder.state === 'submitted' || factoryHold) &&
            liveOrder.kind !== 'refine' &&
            liveOrder.kind !== 'review'
          ) {
            actions.push('revise');
            if (liveOrder.state === 'submitted' && acceptBlockedReasons.length === 0) {
              actions.push('accept');
            }
          }
          if (
            liveOrder.state === 'submitted' &&
            liveOrder.kind !== 'refine' &&
            liveOrder.kind !== 'review' &&
            issue.kind === 'task' &&
            reviewGate !== null &&
            !reviewGate.validPass
          ) {
            const record = reviewGate.record;
            if (
              reviewGate.blockedReason === INDEPENDENT_REVIEW_STALE ||
              record === null ||
              record.state === 'cancelled' ||
              record.state === 'invalidated'
            ) {
              actions.push('request_review');
            } else if (
              record.state === 'pending' ||
              (record.state === 'decided' && record.verdict !== 'pass')
            ) {
              actions.push('cancel_review');
            }
          }
        }
        if (
          !liveOrder &&
          childRows.length > 0 &&
          childRows.every((c) => c.status === 'done' || c.status === 'cancelled') &&
          issue.status !== 'done' &&
          issue.status !== 'cancelled'
        ) {
          actions.push('acknowledge_children');
        }
      }
      let mergedPullRequests: string[] = [];
      if (managedFamily) {
        const shippable = await loadShippability(tx, issue);
        if (shippable.refusal === null) {
          actions.push('mark_shipped');
          mergedPullRequests = shippable.pullRequests;
        }
      }
      let queueBlockedReason: string | null = null;
      if (managedFamily && !liveOrder) {
        const eligibility = await evaluateAutoQueueEligibilityTx(tx, issue, projectRow);
        if (eligibility.status === 'eligible') {
          actions.push('queue');
        } else if (
          issue.status !== 'done' &&
          eligibility.status === 'ineligible' &&
          eligibility.block.kind !== 'live_order'
        ) {
          queueBlockedReason = autoQueueBlockedReasonText(eligibility.block);
        }
      }
      let waiting: WaitingReason | null = null;
      if (
        managedFamily &&
        liveOrder &&
        (liveOrder.state === 'queued' || liveOrder.state === 'retry_wait') &&
        (issue.status === 'backlog' || issue.status === 'todo')
      ) {
        const at = now();
        const context = await loadWaitingContext(
          tx,
          liveOrder.kind === 'review' ? [liveOrder.id] : [],
          at,
        );
        const repoIds = liveOrder.snapshot.allowedRepositoryIds ?? [];
        const existingRepos =
          repoIds.length > 0
            ? await tx
                .select({ id: repositories.id })
                .from(repositories)
                .where(inArray(repositories.id, repoIds))
            : [];
        waiting = waitingReason({
          now: at,
          projectId: projectRow.id,
          projectPaused: executionMode === 'paused',
          scopeVersion: issue.scopeVersion,
          order: liveOrder,
          unmetPredecessors: await loadUnmetPredecessors(tx, issueId),
          duplicateOfKey: (await loadDuplicateCanonical(tx, issueId))?.key ?? null,
          repositoryMissing: existingRepos.length < new Set(repoIds).size,
          review: context.reviewByOrder.get(liveOrder.id) ?? null,
          agents: context.agents,
        });
      }
      let markedShipped = false;
      if (issue.status === 'done') {
        // The latest move into done decides: a later acceptance after a
        // reopen must not keep reading as marked by hand.
        const [completion] = await tx
          .select({ payload: activities.payload })
          .from(activities)
          .where(
            and(
              eq(activities.issueId, issueId),
              eq(activities.kind, 'status_changed'),
              sql`${activities.payload}->>'to' = 'done'`,
            ),
          )
          .orderBy(desc(activities.id))
          .limit(1);
        markedShipped = (completion?.payload as { markedShipped?: unknown } | undefined)?.markedShipped === true;
      }

      return {
        issue: { ...issue, executionMode },
        project: {
          id: projectRow.id,
          keyPrefix: projectRow.keyPrefix,
          executionMode,
          onPrMerged: projectRow.onPrMerged,
        },
        currentOrder,
        lastRun,
        delivery,
        openQuestion: openQuestionRow ?? null,
        blockedReasons,
        acceptBlockedReasons,
        mergeWaitReason,
        availableActions: actions,
        children: childRows,
        subIssueCounts,
        independentReview,
        independentReviewManualRequired,
        mergedPullRequests,
        markedShipped,
        queueBlockedReason,
        waiting,
        steps: issue.kind === 'task' ? await listIssueSteps(tx, issue.id, now()) : [],
        canRequestFullQa: issue.kind === 'task' ? await qa.canRequestFullQa(issue.id, tx) : false,
      };
    });
  }

  return {
    reconcileDelivery,
    reconcileSubmittedForPullRequest,
    reconcileProject,
    evaluateDelivery,
    acceptDelivery,
    getIssueWork,
  };
}
