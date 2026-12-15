import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  deliveries,
  deliveryArtifacts,
  issuePullRequests,
  issueQuestions,
  issues,
  pullRequestMergeObservations,
  pullRequests,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { parsePullRequestNumber } from './pullRequests.js';
import { transitionIssue } from './issueTransitions.js';
import {
  createAutomationRunContext,
  createAutomationsService,
  type AutomationsService,
} from './automations.js';
import { lockWorkOrderContext, type LockedOrderContext } from './workOrders.js';
import type {
  OnPrMerged,
  WorkOrderSnapshot,
} from '../../shared/contracts.js';

export interface ReconcileDeliveryDeps {
  now?: () => Date;
  automations?: AutomationsService;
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
   */
  reconcileProject(projectId: number, limit?: number): Promise<ReconcileProjectResult>;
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
    if (order.kind !== 'implement') blockedReasons.push('not_implement');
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
    if (snapshot.requiresHumanReview) blockedReasons.push('human_review_required');
    if (effectivePolicy(snapshot, project.onPrMerged) !== 'done') {
      blockedReasons.push('policy_not_done');
    }
    if (issue.status !== 'review') blockedReasons.push('issue_not_in_review');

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
          if (check.result !== 'pass') checksPass = false;
        }
        if (seen.size !== expected.size) checksPass = false;
      }
      if (!checksPass) blockedReasons.push('checks_not_passing');
    }

    let artifactsPresent = true;
    for (const role of snapshot.requiredArtifactRoles) {
      const artifact = artifactByRole.get(role.role);
      if (!artifact || artifact.kind !== role.kind) artifactsPresent = false;
    }
    if (!artifactsPresent) blockedReasons.push('missing_artifact');

    // A non-PR outcome has no merge requirement but always requires
    // human acceptance: `requiredPrCount === 0` therefore blocks here
    // alongside the kind/human-review gates above.
    if (requiredPrRoles.length === 0) {
      blockedReasons.push('no_required_pr');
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
      await tx
        .update(issues)
        .set({ contextVersion: ctx.issue.contextVersion + 1 })
        .where(eq(issues.id, ctx.issue.id));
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
      await tx
        .update(workOrders)
        .set({ state: 'accepted', acceptedAt: at, endedAt: at, retryAt: null, holdReason: null })
        .where(eq(workOrders.id, ctx.order.id));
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
  ): Promise<ReconcileProjectResult> {
    if (!Number.isInteger(projectId) || projectId < 1) {
      throw new ApiError(400, 'Project id must be a positive integer', 'INVALID_RESULT');
    }
    const effectiveLimit = Math.max(1, Math.min(limit, RECONCILE_BATCH_LIMIT));
    const rows = await db
      .select({ orderId: workOrders.id })
      .from(workOrders)
      .innerJoin(issues, eq(issues.id, workOrders.issueId))
      .where(
        and(eq(issues.projectId, projectId), eq(workOrders.state, 'submitted')),
      )
      .orderBy(asc(workOrders.id))
      .limit(effectiveLimit);
    let accepted = 0;
    for (const row of rows) {
      const outcome = await reconcileDelivery(row.orderId);
      if (outcome.autoAccepted) accepted += 1;
    }
    return { scanned: rows.length, accepted };
  }

  return { reconcileDelivery, reconcileSubmittedForPullRequest, reconcileProject };
}
