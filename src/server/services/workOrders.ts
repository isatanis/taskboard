import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  agents,
  comments,
  deliveries,
  issueRepositories,
  issues,
  issueQuestions,
  issuePullRequests,
  projectFactoryProfiles,
  projectRepositories,
  projects,
  pullRequests,
  qaRequests,
  repositories,
  reviewRequests,
  workOrders,
} from '../db/schema.js';
import { countSubIssues, maybeCompleteParent } from '../lib/subIssues.js';
import { isStrictProfileTask, tupleFromProfile } from '../lib/modelPolicy.js';
import { ApiError, firstIssueMessage } from '../lib/errors.js';
import {
  snapshotRequiredFieldBytes,
  utf8ByteLength,
  WORK_PROMPT_BUDGET_BYTES,
} from '../lib/contextBudget.js';
import {
  buildInteractiveWorkInstructions,
  buildRefineInteractiveWorkInstructions,
  buildRefineRunnerWorkInstructions,
  buildQaInteractiveWorkInstructions,
  buildQaRunnerWorkInstructions,
  buildReviewInteractiveWorkInstructions,
  buildReviewRunnerWorkInstructions,
  buildRunnerWorkInstructions,
} from '../lib/instructions.js';
import { buildDefaultWorkSnapshot } from '../lib/defaultWorkSnapshot.js';
import { deriveWorkBranch } from '../lib/workBranch.js';
import { loadLatestGuidance } from './projects.js';
import { bumpContext, bumpQueueRevision, lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import { insertWorkEvent } from './workEvents.js';
import {
  ownerKeySchema,
  workOrderSnapshotSchema,
  type ModelPolicy,
  type ModelProfileTuple,
  type WorkOrderKind,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

export type WorkOrder = typeof workOrders.$inferSelect;

export interface WorkOrdersServiceDeps {
  now?: () => Date;
}

export interface WorkOrdersService {
  /**
   * Human approval of the inspected scope version. Creates the queued
   * order and moves the issue to todo+agent atomically. `kind` defaults
   * to `implement` when the snapshot declares repositories, else
   * `research`; later adapters pass it explicitly.
   */
  approve(
    issueId: number,
    expectedScopeVersion: number,
    snapshot: WorkOrderSnapshot | undefined,
    ownerKey: string,
    requestId: string,
    kind?: WorkOrderKind,
  ): Promise<WorkOrder>;
  /** Human stop without cancellation: held/blocked, run ended, question retired. */
  stop(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder>;
  /** Human cancellation: order cancelled, issue cancelled, lease cleared. */
  cancel(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder>;
  /** Deliberate human retry of held/retry_wait work: queued/todo, failures reset. */
  retry(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder>;
  /** End current work back to backlog so scope can be edited and reapproved. */
  supersede(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder>;
  /**
   * Revise a submitted delivery (4C): record written feedback, supersede
   * the submitted order and approve the inspected replacement snapshot
   * in one transaction. Returns the new queued order.
   */
  revise(
    orderId: number,
    ownerKey: string,
    requestId: string,
    input: ReviseWorkOrderInput,
  ): Promise<WorkOrder>;
  /**
   * Acknowledge a managed parent's terminal children (4C): exact
   * current child ids, every child terminal, explicit cancelled-id
   * acknowledgment. All-cancelled children cancel the parent; any
   * done child completes it. Automatic rollup covers parents whose
   * children are all done; acknowledgment remains for cancelled
   * children, stuck parents, and a parent the owner reopened.
   */
  acknowledgeChildren(
    issueId: number,
    ownerKey: string,
    requestId: string,
    input: AcknowledgeChildrenInput,
  ): Promise<AcknowledgeChildrenResult>;
  /**
   * Owner exception to the evidence rule: move an issue with a merged pull
   * request to `done` without accepting a delivery. Records no acceptance,
   * verdict or merge observation.
   */
  markShipped(issueId: number, ownerKey: string, requestId: string): Promise<MarkShippedResult>;
}

export interface MarkShippedResult {
  issueId: number;
  issueStatus: 'done';
}

export interface ReviseWorkOrderInput {
  feedbackMd: string;
  expectedScopeVersion: number;
  expectedDeliveryId?: number;
  snapshot?: WorkOrderSnapshot;
  kind?: WorkOrderKind;
}

export interface AcknowledgeChildrenInput {
  childIds: number[];
  cancelledChildIds: number[];
}

export interface AcknowledgeChildrenResult {
  issueId: number;
  issueStatus: string;
  total: number;
  done: number;
  cancelled: number;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

const ENDED_STATES: readonly WorkOrder['state'][] = ['accepted', 'superseded', 'cancelled'];

const EMPTY_ROLE_SKILL_IDS = {
  implementer: [] as string[],
  reviewer: [] as string[],
  qa: [] as string[],
};

/**
 * Capture the project's factory settings into the approval snapshot.
 * Live orders keep these values even if the owner later edits the
 * profile; absent profile → null pin, default cycle cap 5, empty
 * role skill ids.
 */
export async function applyFactorySnapshotFields(
  tx: Executor,
  issue: Pick<typeof issues.$inferSelect, 'startMode' | 'projectId'>,
  snapshot: WorkOrderSnapshot,
): Promise<void> {
  const [profile] = await tx
    .select()
    .from(projectFactoryProfiles)
    .where(eq(projectFactoryProfiles.projectId, issue.projectId))
    .limit(1);
  snapshot.skillPin =
    profile?.skillPackId && profile.skillPinSha
      ? { packId: profile.skillPackId, sha: profile.skillPinSha }
      : null;
  snapshot.startMode = issue.startMode;
  snapshot.factoryCycleCap = profile?.cycleCap ?? 5;
  snapshot.roleSkillIds = profile?.roleSkillIds ?? EMPTY_ROLE_SKILL_IDS;
  snapshot.alwaysOnRulePath = profile?.alwaysOnRulePath ?? null;
}

export async function deriveSnapshotForIssue(
  tx: Executor,
  issue: Pick<
    typeof issues.$inferSelect,
    'id' | 'title' | 'descriptionMd' | 'acceptanceCriteriaMd' | 'projectId'
  >,
): Promise<{ kind: 'implement' | 'research'; snapshot: WorkOrderSnapshot }> {
  const issueRepoRows = await tx
    .select({ repositoryId: issueRepositories.repositoryId })
    .from(issueRepositories)
    .where(eq(issueRepositories.issueId, issue.id))
    .orderBy(asc(issueRepositories.repositoryId));
  const projectRepoRows = await tx
    .select({ repositoryId: projectRepositories.repositoryId })
    .from(projectRepositories)
    .where(eq(projectRepositories.projectId, issue.projectId))
    .orderBy(asc(projectRepositories.repositoryId));
  const projectRepoIds = new Set(projectRepoRows.map((row) => row.repositoryId));
  const linked = issueRepoRows
    .map((row) => row.repositoryId)
    .filter((id) => projectRepoIds.has(id));
  const repositoryIds =
    linked.length > 0 ? linked : projectRepoRows.map((row) => row.repositoryId);
  return buildDefaultWorkSnapshot({
    title: issue.title,
    descriptionMd: issue.descriptionMd,
    acceptanceCriteriaMd: issue.acceptanceCriteriaMd,
    repositoryIds,
  });
}

async function hydrateDerivedSnapshot(
  tx: Executor,
  issue: Pick<
    typeof issues.$inferSelect,
    'id' | 'title' | 'descriptionMd' | 'acceptanceCriteriaMd' | 'projectId' | 'parentId'
  >,
  previous?: WorkOrderSnapshot,
): Promise<{ kind: 'implement' | 'research'; snapshot: WorkOrderSnapshot }> {
  const derived = await deriveSnapshotForIssue(tx, issue);
  const [profile] = await tx
    .select()
    .from(projectFactoryProfiles)
    .where(eq(projectFactoryProfiles.projectId, issue.projectId))
    .limit(1);
  const candidatePolicy = previous?.modelPolicy ?? profile?.defaultModelPolicy ?? undefined;
  const modelPolicy =
    candidatePolicy !== undefined &&
    !(issue.parentId !== null && candidatePolicy.mode === 'allowed')
      ? candidatePolicy
      : undefined;
  const snapshot: WorkOrderSnapshot = {
    ...derived.snapshot,
    ...(modelPolicy !== undefined ? { modelPolicy } : {}),
    // Absent on a stored snapshot means the pre-7C/manual default.
    // Only a first omitted-snapshot approval inherits the factory flag.
    requiresIndependentReview:
      previous !== undefined
        ? (previous.requiresIndependentReview ?? false)
        : (profile?.requiresIndependentReview ?? false),
  };
  return { kind: derived.kind, snapshot };
}

export interface LockedOrderContext {
  issue: typeof issues.$inferSelect;
  order: WorkOrder;
  project: typeof projects.$inferSelect;
}

/**
 * Lock one order's project → issue → order chain (CONTRACT order). Peeks
 * only locate ids; every decision is re-read under lock. Shared with the
 * delivery reconciler (4B), which must serialize against submission and
 * lifecycle mutations on exactly this chain — never while holding a
 * pull-request lock.
 */
export async function lockWorkOrderContext(
  executor: Executor,
  orderId: number,
): Promise<LockedOrderContext> {
  const [peek] = await executor
    .select({ issueId: workOrders.issueId })
    .from(workOrders)
    .where(eq(workOrders.id, orderId))
    .limit(1);
  if (!peek) throw new ApiError(404, `Work order ${orderId} not found`);
  const [issuePeek] = await executor
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(eq(issues.id, peek.issueId))
    .limit(1);
  if (!issuePeek) throw new ApiError(404, `Issue ${peek.issueId} not found`);
  await lockProjectRow(executor, issuePeek.projectId);
  const issue = await lockIssueRow(executor, peek.issueId);
  const [order] = await executor.select().from(workOrders).where(eq(workOrders.id, orderId)).for('update').limit(1);
  if (!order) throw new ApiError(404, `Work order ${orderId} not found`);
  const [project] = await executor.select().from(projects).where(eq(projects.id, issuePeek.projectId)).limit(1);
  if (!project) throw new ApiError(404, `Project ${issuePeek.projectId} not found`);
  return { issue, order, project };
}

/**
 * End any live run and retire any OPEN question for an order's issue
 * (Fix D I9 — the one shared termination semantics, also used to end
 * review orders on cancellation/disposal): a `waiting_answer` run is
 * already terminal-shaped (it finished at the ask, `finishedAt` set)
 * but not ended, so it is cancelled too, preserving that original
 * finish instant via COALESCE instead of rewriting history. Answered
 * questions are history and are never withdrawn here.
 */
export async function endLiveWorkTx(
  tx: Executor,
  order: Pick<WorkOrder, 'id' | 'issueId'>,
  at: Date,
  actorKind: 'user' | 'agent' | 'system' = 'user',
  reason = 'ended_by_human',
): Promise<void> {
  const liveRuns = await tx
    .select({ id: agentRuns.id, state: agentRuns.state })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orderId, order.id),
        inArray(agentRuns.state, ['running', 'waiting_answer']),
      ),
    );
  await tx
    .update(agentRuns)
    .set({
      state: 'cancelled',
      finishedAt: sql`coalesce(${agentRuns.finishedAt}, ${at})`,
    })
    .where(
      and(
        eq(agentRuns.orderId, order.id),
        inArray(agentRuns.state, ['running', 'waiting_answer']),
      ),
    );
  for (const run of liveRuns) {
    await insertWorkEvent(tx, {
      issueId: order.issueId,
      orderId: order.id,
      runId: run.id,
      kind: 'run_cancelled',
      at,
      actorKind,
      reason,
      fromState: run.state,
      toState: 'cancelled',
    });
  }
  await tx
    .update(issueQuestions)
    .set({ status: 'withdrawn' })
    .where(and(eq(issueQuestions.issueId, order.issueId), eq(issueQuestions.status, 'open')));
}

/**
 * Terminally disposition every review bound to a source order whose
 * lifecycle just ended (Fix D I6), inside the caller's transaction
 * under the same project lock that performed the source transition.
 * Housed here (not in reviews.ts) because every hook point is a
 * work-order lifecycle transition and reviews.ts already depends on
 * this module — the reverse import would cycle.
 *
 * - `pending` reviews are cancelled: live review work ends with the
 *   shared open-only semantics, the review order is cancelled
 *   (superseded if it somehow already submitted), the request row
 *   becomes `cancelled`, a `review_invalidated` fact is recorded
 *   against the review issue/order, and — when this disposal ends
 *   the review order — the review issue is cancelled.
 * - `decided` reviews keep their verdict fact (`review_requests` row
 *   and `review_decided` event untouched, queryable forever); only
 *   the review order ends as historical (`superseded` when submitted,
 *   otherwise `cancelled`) and — when this disposal ends it — the
 *   review issue completes (`done`).
 *
 * Idempotent: already-cancelled requests are skipped, and a decided
 * review whose issue is already terminal is left alone, so a second
 * call under the same transition is a no-op.
 *
 * Ownership invariant (Fix I): this disposal may transition the
 * review issue's status only when it ends the review order itself
 * in this transaction. If the review order already ended earlier
 * (superseded/cancelled/accepted), authority over the issue was
 * relinquished at that moment: the request cancellation / verdict
 * facts above still record, but the issue status is untouched — it
 * may since have been repurposed for unrelated work, replaced by a
 * new order, or reopened. One-live-order uniqueness means a
 * replacement can only exist after the review order ended, so this
 * single rule subsumes the former live-/accepted-replacement
 * guards (Fixes F and H).
 * Lock order after the caller's project→source issue→order
 * chain: review issue → review order → request row — the same order
 * the verdict-recording path takes via the run context.
 */
export async function disposeReviewsForSourceOrderTx(
  tx: Executor,
  args: {
    sourceOrderId: number;
    at: Date;
    actorKind: 'user' | 'system';
    reason: 'source_accepted' | 'source_cancelled' | 'source_superseded';
  },
): Promise<void> {
  const rows = await tx
    .select()
    .from(reviewRequests)
    .where(eq(reviewRequests.sourceOrderId, args.sourceOrderId))
    .orderBy(asc(reviewRequests.id));
  const actor = args.actorKind === 'user' ? { kind: 'user' as const } : { kind: null };
  for (const peekRow of rows) {
    if (peekRow.state !== 'pending' && peekRow.state !== 'decided') continue;
    const reviewIssue = await lockIssueRow(tx, peekRow.reviewIssueId);
    let reviewOrder: WorkOrder | null = null;
    if (peekRow.reviewOrderId !== null) {
      const [locked] = await tx
        .select()
        .from(workOrders)
        .where(eq(workOrders.id, peekRow.reviewOrderId))
        .for('update')
        .limit(1);
      reviewOrder = locked ?? null;
    }
    const [row] = await tx
      .select()
      .from(reviewRequests)
      .where(eq(reviewRequests.id, peekRow.id))
      .for('update')
      .limit(1);
    if (!row || (row.state !== 'pending' && row.state !== 'decided')) continue;
    const orderEnded =
      reviewOrder !== null && (ENDED_STATES as readonly string[]).includes(reviewOrder.state);
    // Fix I ownership: only a review order this transaction ends
    // itself still owns its issue; an already-ended order
    // relinquished the issue when it ended (see the invariant above).
    let endsOrderNow = false;

    if (reviewOrder !== null && !orderEnded) {
      endsOrderNow = true;
      await endLiveWorkTx(
        tx,
        { id: reviewOrder.id, issueId: reviewOrder.issueId },
        args.at,
        args.actorKind,
        args.reason,
      );
      const endState = reviewOrder.state === 'submitted' ? 'superseded' : 'cancelled';
      await tx
        .update(workOrders)
        .set({ state: endState, endedAt: args.at, retryAt: null, holdReason: null })
        .where(eq(workOrders.id, reviewOrder.id));
      await insertWorkEvent(tx, {
        issueId: reviewOrder.issueId,
        orderId: reviewOrder.id,
        kind: endState === 'superseded' ? 'order_superseded' : 'order_cancelled',
        at: args.at,
        actorKind: args.actorKind,
        reason: args.reason,
        fromState: reviewOrder.state,
        toState: endState,
      });
    }

    const issueTerminal = reviewIssue.status === 'done' || reviewIssue.status === 'cancelled';
    if (row.state === 'pending') {
      await tx
        .update(reviewRequests)
        .set({ state: 'cancelled' })
        .where(eq(reviewRequests.id, row.id));
      await insertWorkEvent(tx, {
        issueId: row.reviewIssueId,
        orderId: row.reviewOrderId,
        kind: 'review_invalidated',
        at: args.at,
        actorKind: args.actorKind,
        reason: args.reason,
        fromState: 'pending',
        toState: 'cancelled',
      });
      if (endsOrderNow && !issueTerminal) {
        await transitionIssue(tx, reviewIssue, {
          actor,
          cause: 'work_order',
          toStatus: 'cancelled',
          at: args.at,
          statusPayloadExtra: { reviewRequestId: row.id, reviewInvalidated: true },
        });
      }
    } else if (endsOrderNow && !issueTerminal) {
      // Decided: the request row/verdict stay exactly as recorded;
      // only the review issue completes as history.
      await transitionIssue(tx, reviewIssue, {
        actor,
        cause: 'work_order',
        toStatus: 'done',
        at: args.at,
        statusPayloadExtra: { reviewRequestId: row.id, reviewEnded: true },
      });
    }
  }
}

type Shippability =
  | { refusal: string }
  | { refusal: null; liveOrder: WorkOrder | null; pullRequests: string[] };

/**
 * Whether the owner may mark this issue shipped. One rule for the action and
 * for the issue view that offers it; the caller holds the project→issue locks.
 */
export async function loadShippability(
  tx: Executor,
  issue: Pick<typeof issues.$inferSelect, 'id' | 'key' | 'status' | 'kind'>,
): Promise<Shippability> {
  const refuse = (reason: string): Shippability => ({
    refusal: `Issue ${issue.key} cannot be marked as shipped: ${reason}`,
  });
  if (issue.status === 'done') return refuse('it is already done');
  const [child] = await tx.select({ id: issues.id }).from(issues).where(eq(issues.parentId, issue.id)).limit(1);
  if (child) return refuse('it has sub-issues; acknowledge them instead');
  const [review] = await tx.select({ id: reviewRequests.id }).from(reviewRequests).where(eq(reviewRequests.reviewIssueId, issue.id)).limit(1);
  const [qa] = await tx.select({ id: qaRequests.id }).from(qaRequests).where(eq(qaRequests.qaIssueId, issue.id)).limit(1);
  if (issue.kind !== 'task' || review || qa) return refuse('review and QA issues are finished by their own run');

  const [latest] = await tx
    .select()
    .from(workOrders)
    .where(eq(workOrders.issueId, issue.id))
    .orderBy(desc(workOrders.id))
    .limit(1)
    .for('update');
  const liveOrder = latest && !ENDED_STATES.includes(latest.state) ? latest : null;
  const [running] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.issueId, issue.id), eq(agentRuns.state, 'running')))
    .limit(1);
  if (running || liveOrder?.state === 'running') return refuse('an agent run is in progress; stop it first');
  if (liveOrder === null && !(issue.status === 'cancelled' && latest?.state === 'cancelled')) {
    return refuse('it has no open work order and was not cancelled from one');
  }

  const merged = await tx
    .select({ slug: repositories.slug, number: pullRequests.number, url: pullRequests.url })
    .from(issuePullRequests)
    .innerJoin(pullRequests, eq(pullRequests.id, issuePullRequests.pullRequestId))
    .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
    .where(and(eq(issuePullRequests.issueId, issue.id), eq(pullRequests.state, 'merged')))
    .orderBy(asc(pullRequests.id));
  if (merged.length === 0) return refuse('no linked pull request is known to be merged');
  return {
    refusal: null,
    liveOrder,
    pullRequests: merged.map((pr) => (pr.number === null ? pr.url : `${pr.slug}#${pr.number}`)),
  };
}

/**
 * Managed lifecycle mutations (2B, service-level only — no REST/MCP
 * surface until 4C). Human identity arrives as an owner key derived by
 * the session adapter (`user:<id>`); token owners are refused (403) —
 * approval is never a machine act. Every mutation runs through
 * `withReceipt` (exactly-once per owner/operation/request UUID) and
 * takes locks in CONTRACT order: project row first, then issue, order,
 * run, question. The snapshot is parsed on write and never updated;
 * scope changes supersede the order and approve a fresh one.
 */
/**
 * Approval-time budget guard (5B): the snapshot's required content —
 * objective, exclusions, criteria, artifact roles, and the pinned
 * project guidance — plus the fixed prompt skeleton around it must fit
 * the 24 KiB builder budget. Rejected here, at approval, with the
 * largest fields named, instead of failing fail-closed at acquisition.
 * The builder remains authoritative at run time (decisions and handoff
 * can only grow after approval, and those take the typed-hold path).
 */
export function assertSnapshotFitsBudget(args: {
  snapshot: WorkOrderSnapshot;
  issueKey: string;
  issueTitle: string;
  repositoryLinesBytes: number;
  kind: WorkOrderKind;
}): void {
  const fields = snapshotRequiredFieldBytes({
    objective: args.snapshot.objective,
    description: args.snapshot.description,
    exclusions: args.snapshot.exclusions ?? [],
    criteria: args.snapshot.criteria,
    requiredArtifactRoles: args.snapshot.requiredArtifactRoles,
    projectGuidanceBodyMd: args.snapshot.projectGuidanceBodyMd ?? '',
  });
  const fieldTotal = fields.reduce((sum, field) => sum + field.bytes, 0);
  // Refine and review orders carry the longer read-only instructions
  // (7B/7C); the acquiring agent kind is unknown at approval, so the
  // kind-appropriate pair is measured, mirroring the context probe.
  const instructionsBytes =
    args.kind === 'review'
      ? Math.max(
          utf8ByteLength(buildReviewRunnerWorkInstructions(args.issueKey)),
          utf8ByteLength(buildReviewInteractiveWorkInstructions(args.issueKey)),
        )
      : args.kind === 'qa'
        ? Math.max(
            utf8ByteLength(buildQaRunnerWorkInstructions(args.issueKey)),
            utf8ByteLength(buildQaInteractiveWorkInstructions(args.issueKey)),
          )
      : args.kind === 'refine'
        ? Math.max(
            utf8ByteLength(buildRefineRunnerWorkInstructions(args.issueKey)),
            utf8ByteLength(buildRefineInteractiveWorkInstructions(args.issueKey)),
          )
        : Math.max(
            utf8ByteLength(buildRunnerWorkInstructions(args.issueKey)),
            utf8ByteLength(buildInteractiveWorkInstructions(args.issueKey)),
          );
  const skeletonBytes =
    utf8ByteLength(
      `Approved scope for ${args.issueKey}\nObjective: \n${args.snapshot.description ? 'Description: \n' : ''}Criteria:\nRequired artifacts:\nIssue ${args.issueKey}: ${args.issueTitle}\nStatus: in_progress | Priority: none\nRepositories:\nInstructions:\nWork only in the repositories listed above; use exactly the branch ${deriveWorkBranch(args.issueKey, args.issueTitle)} in each repository you change. If a pull request for that branch already exists, push to it and do not open another; otherwise open one. Mention ${args.issueKey} in the PR description.\n`,
    ) +
    args.repositoryLinesBytes +
    instructionsBytes +
    // Headroom for section separators and the small capped sections a
    // fresh order can carry at acquisition (known-good references).
    1024;
  const total = fieldTotal + skeletonBytes;
  if (total > WORK_PROMPT_BUDGET_BYTES) {
    const largest = fields
      .slice(0, 4)
      .map((field) => `${field.field} (${field.bytes} bytes)`)
      .join(', ');
    throw new ApiError(
      409,
      `CONTEXT_BUDGET_EXCEEDED: the required scope for ${args.issueKey} is about ${total} bytes, over the 24 KiB (${WORK_PROMPT_BUDGET_BYTES} bytes) context budget; largest required fields: ${largest}. Shorten the named fields (objective, criteria, exclusions, or the pinned project guidance) and approve again`,
      'CONTEXT_BUDGET_EXCEEDED',
    );
  }
}

/**
 * Distinct registered tuples for one profile id (7A review C1).
 * Several agents may carry the same profile id (one profile on many
 * machines); they must agree on the tuple or the approver must
 * supply the definition explicitly.
 */
async function lookupRegisteredTuples(
  executor: Executor,
  profileId: string,
): Promise<ModelProfileTuple[]> {
  const rows = await executor
    .select({ modelProfile: agents.modelProfile })
    .from(agents)
    .where(sql`${agents.modelProfile}->>'profileId' = ${profileId}`);
  const byKey = new Map<string, ModelProfileTuple>();
  for (const row of rows) {
    const tuple = tupleFromProfile(row.modelProfile);
    if (tuple === null) continue;
    const key = JSON.stringify([
      tuple.provider,
      tuple.model,
      tuple.reasoningEffort ?? null,
      tuple.pricingSupported ?? null,
    ]);
    byKey.set(key, tuple);
  }
  return [...byKey.values()];
}

/**
 * Monetary-ceiling gate (7A review I2): the ceiling is recorded
 * only — the server runs no pricing engine and enforces nothing by
 * estimation. Approval therefore requires BOTH operator assertions:
 * `cycleLimits.pricingSupported` and `pricingSupported` on every
 * required profile definition. Neither assertion is verified
 * server-side; an unsupported ceiling is never assumed zero.
 */
function assertCeilingAssertions(args: {
  issueKey: string;
  snapshot: WorkOrderSnapshot;
  resolvedTuples: Array<ModelProfileTuple | null>;
}): void {
  const limits = args.snapshot.cycleLimits;
  if (limits?.maxCostMicros === undefined) return;
  const bothMessage = `Issue ${args.issueKey} carries a monetary ceiling, which is RECORDED ONLY (this server runs no pricing engine and does not enforce ceilings by estimation): approval requires BOTH operator assertions — cycleLimits.pricingSupported and pricingSupported on the required model profile definition — or remove the ceiling. Neither assertion is verified server-side`;
  if (limits.pricingSupported !== true) {
    throw new ApiError(409, bothMessage);
  }
  if (
    args.resolvedTuples.length === 0 ||
    args.resolvedTuples.some((tuple) => tuple === null || tuple.pricingSupported !== true)
  ) {
    throw new ApiError(409, bothMessage);
  }
}

/**
 * Strict model-policy approval gate (7A + review C1/I2/I3). Every
 * child/review task (priority-independent) must carry `inherit` with
 * an explicit parent (controller) profile, or — when no parent
 * identity exists — an explicit `exact` profile; absent and
 * `allowed` are refused for them. The snapshot policy is resolved to
 * FULL tuples here: approver-supplied provider/model win; otherwise
 * the unique registered profile definition for the id fills them
 * (exact/inherit refuse when no unique definition exists). The
 * resolved policy is what gets stored in the immutable snapshot.
 * Runs inside the approval transaction before anything is inserted,
 * so a refusal leaves the issue exactly as it was.
 */
export async function resolveModelPolicyForApproval(
  executor: Executor,
  args: {
    issueKey: string;
    parentId: number | null;
    kind: WorkOrderKind;
    snapshot: WorkOrderSnapshot;
    allowMissingStrictPolicy?: boolean;
  },
): Promise<ModelPolicy | undefined> {
  const policy = args.snapshot.modelPolicy;
  if (isStrictProfileTask({ kind: args.kind, parentId: args.parentId })) {
    if (policy === undefined && args.allowMissingStrictPolicy !== true) {
      throw new ApiError(
        409,
        `Issue ${args.issueKey} is a child/review task and requires a strict model policy before approval: use modelPolicy inherit with the explicit parent (controller) profile, or exact with an explicit profile when no parent identity exists — a different model profile is never substituted for this work`,
      );
    }
    if (policy?.mode === 'allowed') {
      throw new ApiError(
        409,
        `Issue ${args.issueKey} is a child/review task and cannot be approved with an allowed-profile list: use modelPolicy inherit with the explicit parent (controller) profile, or exact with an explicit profile when no parent identity exists`,
      );
    }
  }
  if (policy === undefined) {
    assertCeilingAssertions({ ...args, resolvedTuples: [] });
    return undefined;
  }

  const suppliedTuple = (
    id: string,
    fields: {
      provider?: string;
      model?: string;
      reasoningEffort?: string;
      pricingSupported?: boolean;
    },
  ): ModelProfileTuple | null =>
    fields.provider !== undefined && fields.model !== undefined
      ? {
          profileId: id,
          provider: fields.provider,
          model: fields.model,
          ...(fields.reasoningEffort !== undefined
            ? { reasoningEffort: fields.reasoningEffort }
            : {}),
          ...(fields.pricingSupported !== undefined
            ? { pricingSupported: fields.pricingSupported }
            : {}),
        }
      : null;

  async function resolveRequiredTuple(
    id: string,
    fields: {
      provider?: string;
      model?: string;
      reasoningEffort?: string;
      pricingSupported?: boolean;
    },
  ): Promise<ModelProfileTuple> {
    const supplied = suppliedTuple(id, fields);
    if (supplied !== null) return supplied;
    const registered = await lookupRegisteredTuples(executor, id);
    if (registered.length === 0) {
      throw new ApiError(
        409,
        `Issue ${args.issueKey} requires model profile ${id}, but the snapshot supplies no provider/model tuple and no registered agent profile defines it: supply provider and exact model in the model policy, or register the profile first — a partial or unknown tuple is never guessed`,
      );
    }
    if (registered.length > 1) {
      throw new ApiError(
        409,
        `Registered agents disagree on the tuple for model profile ${id}: supply provider and exact model explicitly in the model policy instead of relying on registration`,
      );
    }
    return registered[0]!;
  }

  if (policy.mode === 'exact' || policy.mode === 'inherit') {
    const id = policy.mode === 'exact' ? policy.profileId : policy.parent;
    const tuple = await resolveRequiredTuple(id, policy);
    assertCeilingAssertions({ ...args, resolvedTuples: [tuple] });
    const withTuple = {
      provider: tuple.provider,
      model: tuple.model,
      ...(tuple.reasoningEffort !== undefined ? { reasoningEffort: tuple.reasoningEffort } : {}),
      ...(tuple.pricingSupported !== undefined
        ? { pricingSupported: tuple.pricingSupported }
        : {}),
    };
    return policy.mode === 'exact'
      ? { mode: 'exact', profileId: id, ...withTuple }
      : { mode: 'inherit', parent: id, ...withTuple };
  }

  // allowed: resolve each entry best-effort. Entries nobody has
  // registered yet stay id-only in the snapshot; at acquisition the
  // matched agent's registered tuple becomes the required tuple.
  const profiles: ModelProfileTuple[] = [];
  const resolvedTuples: Array<ModelProfileTuple | null> = [];
  for (const id of policy.profileIds) {
    const entry = (policy.profiles ?? []).find((p) => p.profileId === id) ?? null;
    if (entry !== null) {
      profiles.push(entry);
      resolvedTuples.push(entry);
      continue;
    }
    const registered = await lookupRegisteredTuples(executor, id);
    if (registered.length === 1) {
      profiles.push(registered[0]!);
      resolvedTuples.push(registered[0]!);
    } else {
      resolvedTuples.push(null);
    }
  }
  assertCeilingAssertions({ ...args, resolvedTuples });
  return {
    mode: 'allowed',
    profileIds: [...policy.profileIds],
    ...(profiles.length > 0 ? { profiles } : {}),
  };
}

/** Rendered repository-line bytes for the approval estimate (builder format). */
export function repositoryLinesBytes(
  rows: { slug: string; folderHint: string | null; defaultBranch: string; id: number }[],
  snapshot: WorkOrderSnapshot,
): number {
  const baseByRepo = new Map(
    (snapshot.initialBaseCommits ?? []).map((b) => [b.repositoryId, b.commitSha]),
  );
  return rows.reduce(
    (sum, row) =>
      sum +
      utf8ByteLength(
        `- ${row.slug} folder_hint: ${row.folderHint ?? 'not set'} default_branch: ${row.defaultBranch} base_sha: ${baseByRepo.get(row.id) ?? 'not recorded'}\n`,
      ),
    0,
  );
}

export function createWorkOrdersService(db: Db, deps?: WorkOrdersServiceDeps): WorkOrdersService {
  const now = deps?.now ?? (() => new Date());

  function assertHumanOwner(ownerKey: string): void {
    const parsed = ownerKeySchema.safeParse(ownerKey);
    if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
    if (!parsed.data.startsWith('user:')) {
      throw new ApiError(403, 'Managed work-order approval and lifecycle operations require a human user');
    }
  }

  async function loadOrderByRef(executor: ReceiptExecutor, resultRef: string): Promise<WorkOrder> {
    const match = /^work_order:([1-9][0-9]*)$/.exec(resultRef);
    if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a work order reference`);
    const [row] = await executor
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, Number(match[1])))
      .limit(1);
    if (!row) throw new ApiError(409, 'Recorded work order no longer exists');
    return row;
  }

  async function findLiveOrder(executor: Executor, issueId: number): Promise<WorkOrder | undefined> {
    const [row] = await executor
      .select()
      .from(workOrders)
      .where(and(eq(workOrders.issueId, issueId), notInArray(workOrders.state, [...ENDED_STATES])))
      .limit(1);
    return row;
  }

  const lockOrderContext = lockWorkOrderContext;

  type BoundReviewPeek = {
    id: number;
    sourceOrderId: number;
    reviewIssueId: number;
  };

  async function peekBoundReview(tx: Executor, orderId: number): Promise<BoundReviewPeek | undefined> {
    const [boundPeek] = await tx
      .select({
        id: reviewRequests.id,
        sourceOrderId: reviewRequests.sourceOrderId,
        reviewIssueId: reviewRequests.reviewIssueId,
      })
      .from(reviewRequests)
      .where(eq(reviewRequests.reviewOrderId, orderId))
      .limit(1);
    return boundPeek;
  }

  // A review order's cancel or supersede also writes the source issue
  // (pending request + context). Lock source issue → source order →
  // review issue → review order, matching review submission, so this
  // path cannot invert against a concurrent verdict.
  async function lockReviewOrderOrIssue(
    tx: Executor,
    orderId: number,
  ): Promise<{
    boundPeek: BoundReviewPeek | undefined;
    sourceIssue: typeof issues.$inferSelect | null;
    sourceOrder: WorkOrder | null;
    issue: typeof issues.$inferSelect;
    order: WorkOrder;
  }> {
    const boundPeek = await peekBoundReview(tx, orderId);
    if (boundPeek) {
      const sourceCtx = await lockWorkOrderContext(tx, boundPeek.sourceOrderId);
      const issue = await lockIssueRow(tx, boundPeek.reviewIssueId);
      const [lockedOrder] = await tx
        .select()
        .from(workOrders)
        .where(eq(workOrders.id, orderId))
        .for('update')
        .limit(1);
      if (!lockedOrder) throw new ApiError(404, `Work order ${orderId} not found`);
      return {
        boundPeek,
        sourceIssue: sourceCtx.issue,
        sourceOrder: sourceCtx.order,
        issue,
        order: lockedOrder,
      };
    }
    const ctx = await lockOrderContext(tx, orderId);
    return {
      boundPeek: undefined,
      sourceIssue: null,
      sourceOrder: null,
      issue: ctx.issue,
      order: ctx.order,
    };
  }

  async function closePendingBoundReview(
    tx: Executor,
    args: {
      boundPeek: BoundReviewPeek | undefined;
      sourceIssue: typeof issues.$inferSelect | null;
      sourceOrder: WorkOrder | null;
      reviewIssue: typeof issues.$inferSelect;
      orderId: number;
    },
  ): Promise<void> {
    if (!args.boundPeek || !args.sourceIssue || !args.sourceOrder) return;
    const [bound] = await tx
      .select()
      .from(reviewRequests)
      .where(eq(reviewRequests.id, args.boundPeek.id))
      .for('update')
      .limit(1);
    // Decided requests keep their verdict fact. Only a still-
    // pending request bound to this order is cancelled here.
    if (bound && bound.reviewOrderId === args.orderId && bound.state === 'pending') {
      await tx
        .update(reviewRequests)
        .set({ state: 'cancelled' })
        .where(eq(reviewRequests.id, bound.id));
      await bumpContext(tx, args.sourceIssue.id);
      await tx.insert(comments).values({
        issueId: args.sourceIssue.id,
        authorKind: 'user',
        bodyMd: `Independent review request #${String(bound.id)} (${args.reviewIssue.key}) was cancelled by the owner. ${args.sourceOrder.snapshot.requiresIndependentReview === true ? 'The snapshotted independent-review requirement remains until a passing verdict on the current revision.' : 'Ordinary acceptance rules apply again.'}`,
      });
    }
  }

  async function endLiveWork(
    tx: Executor,
    order: WorkOrder,
    at: Date,
    actorKind: 'user' | 'agent' | 'system' = 'user',
  ): Promise<void> {
    await endLiveWorkTx(tx, order, at, actorKind);
  }

  /**
   * Record the lifecycle timeline fact when the shared transition helper
   * was a no-op (e.g. already blocked): the human action still happened
   * and must be visible with its actor, without faking a status change.
   */
  async function recordFactIfNoop(
    tx: Executor,
    issueId: number,
    status: WorkOrder['state'] | string,
    payload: Record<string, unknown>,
    changed: boolean,
  ): Promise<void> {
    if (changed) return;
    await tx.insert(activities).values({
      issueId,
      kind: 'status_changed',
      actorKind: 'user',
      payload: { from: status, to: status, ...payload },
    });
  }

  /**
   * Insert the queued order row for an already-validated snapshot.
   * The caller holds the project→issue locks and has superseded any
   * prior live order in the same transaction (revise), so the
   * one-live-order index remains the backstop, mapped to a 409.
   */
  async function insertApprovedOrder(
    tx: Executor,
    issueId: number,
    issueKey: string,
    scopeVersion: number,
    resolvedKind: WorkOrderKind,
    effectiveSnapshot: WorkOrderSnapshot,
    at: Date,
    opts?: { supersedesOrderId?: number | null },
  ): Promise<WorkOrder> {
    try {
      const [inserted] = await tx
        .insert(workOrders)
        .values({
          issueId,
          state: 'queued',
          kind: resolvedKind,
          scopeVersion,
          snapshot: effectiveSnapshot,
          approvedAt: at,
        })
        .returning();
      await insertWorkEvent(tx, {
        issueId,
        orderId: inserted.id,
        supersedesOrderId: opts?.supersedesOrderId ?? null,
        kind: 'order_approved',
        at,
        actorKind: 'user',
        toState: 'queued',
      });
      // Wake hint (7D): a fresh queued order is readiness-changing
      // even when approval lands on an issue already todo+agent (the
      // transition writer then writes no status change to bump from).
      // Callers hold the project lock; the helper no-ops for legacy.
      const [ownerRow] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1);
      if (ownerRow) await bumpQueueRevision(tx, ownerRow.projectId);
      return inserted;
    } catch (err) {
      const code = (err as { code?: unknown; cause?: { code?: unknown } })?.code
        ?? (err as { cause?: { code?: unknown } })?.cause?.code;
      if (code === '23505') {
        throw new ApiError(409, `Issue ${issueKey} already has a current work order; stop, cancel or supersede it before approving new work`);
      }
      throw err;
    }
  }

  async function approve(
    issueId: number,
    expectedScopeVersion: number,
    snapshot: WorkOrderSnapshot | undefined,
    ownerKey: string,
    requestId: string,
    kind?: WorkOrderKind,
  ): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    let explicitSnapshot: WorkOrderSnapshot | undefined;
    if (snapshot !== undefined) {
      const parsed = workOrderSnapshotSchema.safeParse(snapshot);
      if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
      explicitSnapshot = parsed.data;
    }
    const explicitKind: WorkOrderKind | undefined =
      kind ??
      (explicitSnapshot === undefined
        ? undefined
        : explicitSnapshot.allowedRepositoryIds.length > 0
          ? 'implement'
          : 'research');
    // Review orders (7C) are created only by the reviews service from a
    // submitted delivery binding — generic approval must never mint one
    // (that would let an implementer approve their own review).
    if (explicitKind === 'review') {
      throw new ApiError(
        409,
        'Review orders are created by an independent review request on a submitted delivery, not by generic approval',
      );
    }
    if (explicitKind === 'qa') {
      throw new ApiError(
        409,
        'QA orders are created by the server when an implement order is accepted, not by generic approval',
      );
    }

    const outcome = await withReceipt(
      db,
      {
        ownerKey,
        operation: 'approve_work_order',
        requestId,
        input: {
          issueId,
          expectedScopeVersion,
          kind: explicitKind ?? null,
          snapshot: explicitSnapshot ?? null,
        },
      },
      async (tx) => {
        const [peek] = await tx.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, issueId)).limit(1);
        if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);
        await lockProjectRow(tx, peek.projectId);
        const issue = await lockIssueRow(tx, issueId);
        const [project] = await tx.select().from(projects).where(eq(projects.id, peek.projectId)).limit(1);
        if (!project) throw new ApiError(404, `Project ${peek.projectId} not found`);
        if (project.executionMode === 'legacy') {
          throw new ApiError(
            409,
            `Project ${project.keyPrefix} uses legacy execution; managed approval requires a managed project`,
          );
        }
        if (expectedScopeVersion !== issue.scopeVersion) {
          throw new ApiError(
            409,
            `Stale scope version for issue ${issue.key}: expected ${expectedScopeVersion}, current is ${issue.scopeVersion}; re-read the issue and approve the current scope`,
          );
        }
        let previousSnapshot: WorkOrderSnapshot | undefined;
        if (explicitSnapshot === undefined) {
          const [latest] = await tx
            .select({ snapshot: workOrders.snapshot })
            .from(workOrders)
            .where(eq(workOrders.issueId, issueId))
            .orderBy(desc(workOrders.id))
            .limit(1);
          previousSnapshot = latest?.snapshot;
        }
        const derived =
          explicitSnapshot === undefined
            ? await hydrateDerivedSnapshot(tx, issue, previousSnapshot)
            : null;
        let parsedSnapshot = explicitSnapshot ?? derived!.snapshot;
        if (explicitSnapshot === undefined) {
          const parsed = workOrderSnapshotSchema.safeParse(parsedSnapshot);
          if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
          parsedSnapshot = parsed.data;
        }
        const resolvedKind: WorkOrderKind = explicitKind ?? derived!.kind;
        if (issue.kind !== 'task') {
          throw new ApiError(
            409,
            `Issue ${issue.key} is a review or QA step and cannot be approved for other work`,
          );
        }
        if (issue.status !== 'backlog' && issue.status !== 'todo') {
          throw new ApiError(
            409,
            `Issue ${issue.key} cannot be approved from status ${issue.status}; approval requires backlog or todo`,
          );
        }
        const [child] = await tx.select({ id: issues.id }).from(issues).where(eq(issues.parentId, issueId)).limit(1);
        if (child) {
          throw new ApiError(409, `Issue ${issue.key} has sub-issues and cannot be approved as a single work order`);
        }
        const [openQuestion] = await tx
          .select({ id: issueQuestions.id })
          .from(issueQuestions)
          .where(and(eq(issueQuestions.issueId, issueId), eq(issueQuestions.status, 'open')))
          .limit(1);
        if (openQuestion) {
          throw new ApiError(409, `Issue ${issue.key} has an open question; answer or retire it before approval`);
        }
        const live = await findLiveOrder(tx, issueId);
        if (live) {
          throw new ApiError(
            409,
            `Issue ${issue.key} already has current work order ${live.id} (${live.state}); stop, cancel or supersede it before approving new work`,
          );
        }
        if (resolvedKind === 'implement' && parsedSnapshot.allowedRepositoryIds.length === 0) {
          throw new ApiError(409, 'An implementation work order requires at least one allowed repository');
        }
        // Refinement orders (7B) are read-only proposal runs on an
        // unscheduled top-level draft. They require an explicit model
        // policy — acquisition then matches the registered profile
        // (including its allowed task kinds) exactly, with no
        // downgrade path — and exactly one required artifact: the
        // `proposal` report that carries the bounded JSON proposal.
        // Applying or rejecting that proposal is the finishing owner
        // act, never delivery acceptance or revision.
        if (resolvedKind === 'refine') {
          if (issue.parentId !== null) {
            throw new ApiError(
              409,
              `Issue ${issue.key} is a sub-issue and cannot be refined: proposal children would nest below a sub-issue (single-level only)`,
            );
          }
          if (issue.status !== 'backlog') {
            throw new ApiError(
              409,
              `Issue ${issue.key} cannot be refined from status ${issue.status}; refinement requires an unscheduled backlog draft`,
            );
          }
          if (parsedSnapshot.modelPolicy === undefined) {
            throw new ApiError(
              409,
              `Issue ${issue.key} is a refinement order and requires an explicit model policy before approval: refine work is restricted to a local profile that supports the refine task kind, and a different model profile is never substituted for it`,
            );
          }
          const roles = parsedSnapshot.requiredArtifactRoles;
          if (
            roles.length !== 1 ||
            roles[0]!.role !== 'proposal' ||
            roles[0]!.kind !== 'report'
          ) {
            throw new ApiError(
              409,
              `Issue ${issue.key} is a refinement order and must require exactly one artifact: the "proposal" report role that carries the bounded JSON proposal`,
            );
          }
        }
        const resolvedModelPolicy = await resolveModelPolicyForApproval(tx, {
          issueKey: issue.key,
          parentId: issue.parentId,
          kind: resolvedKind,
          snapshot: parsedSnapshot,
          allowMissingStrictPolicy: explicitSnapshot === undefined,
        });
        let repoRows: { id: number; slug: string; folderHint: string | null; defaultBranch: string }[] = [];
        if (parsedSnapshot.allowedRepositoryIds.length > 0) {
          repoRows = await tx
            .select({
              id: repositories.id,
              slug: repositories.slug,
              folderHint: repositories.folderHint,
              defaultBranch: repositories.defaultBranch,
            })
            .from(repositories)
            .where(inArray(repositories.id, parsedSnapshot.allowedRepositoryIds));
          const found = new Set(repoRows.map((r) => r.id));
          const missing = parsedSnapshot.allowedRepositoryIds.filter((id) => !found.has(id));
          if (missing.length > 0) {
            throw new ApiError(422, `Unknown repository id(s): ${missing.join(', ')}`);
          }
        }

        const at = now();
        // Snapshot the approved `onPrMerged` policy server-side (4C
        // carry-forward of the 4B minor): always the project's policy
        // in force at approval, never a caller-supplied value — a
        // client cannot stamp a more permissive policy than the
        // project currently carries. Stored once and never updated,
        // so a later project change can tighten auto-acceptance but
        // never silently relax what was approved.
        // The newest project-guidance revision is pinned the same way
        // (5B): read under the project lock at approval, stored once,
        // and never silently replaced during the run — a newer
        // revision only lands via a fresh approval. The budget guard
        // then rejects an oversized required snapshot up front.
        const pinnedGuidance = await loadLatestGuidance(tx, project.id);
        const effectiveSnapshot: WorkOrderSnapshot = {
          ...parsedSnapshot,
          ...(resolvedModelPolicy !== undefined ? { modelPolicy: resolvedModelPolicy } : {}),
          onPrMerged: project.onPrMerged,
          exclusions: parsedSnapshot.exclusions ?? [],
          projectGuidanceRevision: pinnedGuidance?.revision ?? null,
          projectGuidanceBodyMd: pinnedGuidance?.bodyMd ?? '',
        };
        await applyFactorySnapshotFields(tx, issue, effectiveSnapshot);
        assertSnapshotFitsBudget({
          snapshot: effectiveSnapshot,
          issueKey: issue.key,
          issueTitle: issue.title,
          repositoryLinesBytes: repositoryLinesBytes(repoRows, effectiveSnapshot),
          kind: resolvedKind,
        });
        const order = await insertApprovedOrder(
          tx,
          issueId,
          issue.key,
          issue.scopeVersion,
          resolvedKind,
          effectiveSnapshot,
          at,
        );

        const result = await transitionIssue(tx, issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'todo',
          toAssigneeKind: 'agent',
          at,
          statusPayloadExtra: { workOrderId: order.id, managedApproval: true },
        });
        await recordFactIfNoop(tx, issueId, issue.status, { workOrderId: order.id, managedApproval: true }, result.changed);
        if (result.after.claimedAt !== null || result.after.heartbeatAt !== null) {
          await tx.update(issues).set({ claimedAt: null, heartbeatAt: null }).where(eq(issues.id, issueId));
        }
        return { resultRef: `work_order:${order.id}`, value: order };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  async function stop(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    const outcome = await withReceipt(
      db,
      { ownerKey, operation: 'stop_work_order', requestId, input: { orderId } },
      async (tx) => {
        const { issue, order } = await lockOrderContext(tx, orderId);
        if (ENDED_STATES.includes(order.state)) {
          throw new ApiError(409, `Work order ${orderId} is ${order.state} and cannot be stopped`);
        }
        if (order.state === 'submitted') {
          throw new ApiError(409, `Work order ${orderId} is submitted; cancel it instead of stopping`);
        }
        const at = now();
        if (order.state !== 'held') {
          await endLiveWork(tx, order, at);
          const [updated] = await tx
            .update(workOrders)
            .set({ state: 'held', holdReason: 'human_stop', retryAt: null })
            .where(eq(workOrders.id, orderId))
            .returning();
          const result = await transitionIssue(tx, issue, {
            actor: { kind: 'user' },
            cause: 'work_order',
            toStatus: 'blocked',
            at,
            statusPayloadExtra: { workOrderId: orderId, managedStop: true },
          });
          await recordFactIfNoop(tx, issue.id, issue.status, { workOrderId: orderId, managedStop: true }, result.changed);
          await insertWorkEvent(tx, {
            issueId: issue.id,
            orderId,
            kind: 'order_held',
            at,
            actorKind: 'user',
            reason: 'human_stop',
            fromState: order.state,
            toState: 'held',
          });
          return { resultRef: `work_order:${orderId}`, value: updated };
        }
        return { resultRef: `work_order:${orderId}`, value: order };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  async function cancel(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    const outcome = await withReceipt(
      db,
      { ownerKey, operation: 'cancel_work_order', requestId, input: { orderId } },
      async (tx) => {
        const { boundPeek, sourceIssue, sourceOrder, issue, order } = await lockReviewOrderOrIssue(
          tx,
          orderId,
        );
        if (ENDED_STATES.includes(order.state)) {
          throw new ApiError(409, `Work order ${orderId} is ${order.state} and cannot be cancelled`);
        }
        const at = now();
        await endLiveWork(tx, order, at);
        const [updated] = await tx
          .update(workOrders)
          .set({ state: 'cancelled', endedAt: at, retryAt: null, holdReason: null })
          .where(eq(workOrders.id, orderId))
          .returning();
        const result = await transitionIssue(tx, issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'cancelled',
          at,
          statusPayloadExtra: { workOrderId: orderId, managedCancel: true },
        });
        await recordFactIfNoop(tx, issue.id, issue.status, { workOrderId: orderId, managedCancel: true }, result.changed);
        await disposeReviewsForSourceOrderTx(tx, {
          sourceOrderId: orderId,
          at,
          actorKind: 'user',
          reason: 'source_cancelled',
        });
        await closePendingBoundReview(tx, {
          boundPeek,
          sourceIssue,
          sourceOrder,
          reviewIssue: issue,
          orderId,
        });
        await insertWorkEvent(tx, {
          issueId: issue.id,
          orderId,
          kind: 'order_cancelled',
          at,
          actorKind: 'user',
          fromState: order.state,
          toState: 'cancelled',
        });
        return { resultRef: `work_order:${orderId}`, value: updated };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  async function retry(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    const outcome = await withReceipt(
      db,
      { ownerKey, operation: 'retry_work_order', requestId, input: { orderId } },
      async (tx) => {
        const { issue, order } = await lockOrderContext(tx, orderId);
        const [openQuestion] = await tx
          .select({ id: issueQuestions.id })
          .from(issueQuestions)
          .where(and(eq(issueQuestions.issueId, issue.id), eq(issueQuestions.status, 'open')))
          .limit(1);
        if (openQuestion) {
          throw new ApiError(409, `Work order ${orderId} has an open question; answer or retire it before retry`);
        }
        if (order.state !== 'held' && order.state !== 'retry_wait') {
          throw new ApiError(
            409,
            `Work order ${orderId} is ${order.state} and cannot be retried; only held or retry_wait work can be retried by a human`,
          );
        }
        // A prerequisite-reopened hold (5A) is not a retryable failure:
        // the attempt ended against a stale prerequisite, so the only
        // way back is supersede + a fresh approval, never retry.
        if (order.holdReason === 'prerequisite_reopened') {
          throw new ApiError(
            409,
            `Work order ${orderId} is held because a prerequisite was reopened; supersede this order and approve a fresh revision after its prerequisites are done again instead of retrying it`,
          );
        }
        // Factory holds keep the cycle counter. Retrying the same
        // order would immediately re-hold; the owner revises or cancels.
        if (
          order.holdReason === 'factory_cycle_cap' ||
          order.holdReason === 'factory_review_inconclusive'
        ) {
          throw new ApiError(
            409,
            `Work order ${orderId} is held for ${order.holdReason}; revise or cancel it instead of retrying`,
          );
        }
        const at = now();
        const [updated] = await tx
          .update(workOrders)
          .set({ state: 'queued', consecutiveFailures: 0, retryAt: null, holdReason: null })
          .where(eq(workOrders.id, orderId))
          .returning();
        const result = await transitionIssue(tx, issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'todo',
          toAssigneeKind: 'agent',
          at,
          statusPayloadExtra: { workOrderId: orderId, managedRetry: true },
        });
        await recordFactIfNoop(tx, issue.id, issue.status, { workOrderId: orderId, managedRetry: true }, result.changed);
        await insertWorkEvent(tx, {
          issueId: issue.id,
          orderId,
          kind: 'order_retried',
          at,
          actorKind: 'user',
          reason: order.holdReason,
          fromState: order.state,
          toState: 'queued',
        });
        // Wake hint (7D): held/retry_wait -> queued is readiness-
        // changing even when the issue was already todo+agent.
        await bumpQueueRevision(tx, issue.projectId);
        return { resultRef: `work_order:${orderId}`, value: updated };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  async function supersede(orderId: number, ownerKey: string, requestId: string): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    const outcome = await withReceipt(
      db,
      { ownerKey, operation: 'supersede_work_order', requestId, input: { orderId } },
      async (tx) => {
        const { boundPeek, sourceIssue, sourceOrder, issue, order } = await lockReviewOrderOrIssue(
          tx,
          orderId,
        );
        if (ENDED_STATES.includes(order.state)) {
          throw new ApiError(409, `Work order ${orderId} is ${order.state} and cannot be superseded`);
        }
        const at = now();
        await endLiveWork(tx, order, at);
        const [updated] = await tx
          .update(workOrders)
          .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
          .where(eq(workOrders.id, orderId))
          .returning();
        const result = await transitionIssue(tx, issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'backlog',
          toAssigneeKind: 'unassigned',
          at,
          statusPayloadExtra: { workOrderId: orderId, managedSupersede: true },
        });
        await recordFactIfNoop(tx, issue.id, issue.status, { workOrderId: orderId, managedSupersede: true }, result.changed);
        await disposeReviewsForSourceOrderTx(tx, {
          sourceOrderId: orderId,
          at,
          actorKind: 'user',
          reason: 'source_superseded',
        });
        await closePendingBoundReview(tx, {
          boundPeek,
          sourceIssue,
          sourceOrder,
          reviewIssue: issue,
          orderId,
        });
        await insertWorkEvent(tx, {
          issueId: issue.id,
          orderId,
          kind: 'order_superseded',
          at,
          actorKind: 'user',
          fromState: order.state,
          toState: 'superseded',
        });
        return { resultRef: `work_order:${orderId}`, value: updated };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  /**
   * Revise a submitted delivery (4C), or a factory hold waiting on a
   * human (`factory_cycle_cap` / `factory_review_inconclusive`).
   * Evidence stays immutable and reachable through the superseded
   * order, the written feedback lands as a user comment, and the
   * replacement is approved at a new issue scope version so a human
   * revision starts a new factory cycle cap. Factory auto-revision
   * does not take this path and does not bump scope.
   */
  async function revise(
    orderId: number,
    ownerKey: string,
    requestId: string,
    input: ReviseWorkOrderInput,
  ): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    const feedbackMd = input.feedbackMd?.trim() ?? '';
    if (feedbackMd === '') {
      throw new ApiError(400, 'Revision feedback is required');
    }
    let explicitSnapshot: WorkOrderSnapshot | undefined;
    if (input.snapshot !== undefined) {
      const parsed = workOrderSnapshotSchema.safeParse(input.snapshot);
      if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
      explicitSnapshot = parsed.data;
    }
    const explicitKind: WorkOrderKind | undefined =
      input.kind ??
      (explicitSnapshot === undefined
        ? undefined
        : explicitSnapshot.allowedRepositoryIds.length > 0
          ? 'implement'
          : 'research');

    const outcome = await withReceipt(
      db,
      {
        ownerKey,
        operation: 'revise_work_order',
        requestId,
        input: {
          orderId,
          feedbackMd,
          expectedScopeVersion: input.expectedScopeVersion,
          expectedDeliveryId: input.expectedDeliveryId ?? null,
          kind: explicitKind ?? null,
          snapshot: explicitSnapshot ?? null,
        },
      },
      async (tx) => {
        const { issue, order, project } = await lockOrderContext(tx, orderId);
        const derived =
          explicitSnapshot === undefined
            ? await hydrateDerivedSnapshot(tx, issue, order.snapshot)
            : null;
        let parsedSnapshot = explicitSnapshot ?? derived!.snapshot;
        if (explicitSnapshot === undefined) {
          const parsed = workOrderSnapshotSchema.safeParse(parsedSnapshot);
          if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
          parsedSnapshot = parsed.data;
        }
        const resolvedKind: WorkOrderKind = explicitKind ?? derived!.kind;
        if (project.executionMode === 'legacy') {
          throw new ApiError(
            409,
            `Project ${project.keyPrefix} uses legacy execution; managed revision requires a managed project`,
          );
        }
        const factoryHold =
          order.state === 'held' &&
          (order.holdReason === 'factory_cycle_cap' ||
            order.holdReason === 'factory_review_inconclusive');
        if (order.state !== 'submitted' && !factoryHold) {
          throw new ApiError(
            409,
            `Work order ${orderId} is ${order.state}; only a submitted delivery or a factory hold can be revised`,
          );
        }
        // A refinement proposal is answered by preview/edit/apply/
        // reject, never by revision feedback: revising would approve
        // new executable scope from a proposal the owner has not
        // applied. Replacement orders are never refine orders either.
        if (order.kind === 'refine') {
          throw new ApiError(
            409,
            `Work order ${orderId} is a refinement order; preview, edit, apply or reject its proposal instead of revising it`,
          );
        }
        if (resolvedKind === 'refine') {
          throw new ApiError(
            409,
            'A revision cannot approve a refine order; approve refinement separately on an unscheduled backlog draft',
          );
        }
        // A review verdict is a fact, not revisable implementation
        // evidence (7C): the source order is revised with the findings
        // as feedback instead. Replacement orders are never reviews.
        if (order.kind === 'review') {
          throw new ApiError(
            409,
            `Work order ${orderId} is an independent review order; its verdict is recorded as a fact — revise the source order with the findings instead`,
          );
        }
        if (resolvedKind === 'review') {
          throw new ApiError(
            409,
            'A revision cannot approve a review order; independent reviews are requested on a submitted delivery',
          );
        }
        if (order.kind === 'qa' || resolvedKind === 'qa') {
          throw new ApiError(
            409,
            'QA orders are created by the server and cannot be revised; QA defects become follow-up issues',
          );
        }
        if (input.expectedScopeVersion !== issue.scopeVersion) {
          throw new ApiError(
            409,
            `Stale scope version for issue ${issue.key}: expected ${input.expectedScopeVersion}, current is ${issue.scopeVersion}; re-read the issue and revise the current scope`,
          );
        }
        if (input.expectedDeliveryId !== undefined) {
          const [delivery] = await tx
            .select({ id: deliveries.id })
            .from(deliveries)
            .where(eq(deliveries.orderId, orderId))
            .orderBy(desc(deliveries.id))
            .limit(1);
          if (!delivery || delivery.id !== input.expectedDeliveryId) {
            throw new ApiError(
              409,
              `Delivery ${input.expectedDeliveryId} is not the current delivery of work order ${orderId}; re-read the issue before revising`,
            );
          }
        }
        let repoRows: { id: number; slug: string; folderHint: string | null; defaultBranch: string }[] = [];
        if (parsedSnapshot.allowedRepositoryIds.length > 0) {
          repoRows = await tx
            .select({
              id: repositories.id,
              slug: repositories.slug,
              folderHint: repositories.folderHint,
              defaultBranch: repositories.defaultBranch,
            })
            .from(repositories)
            .where(inArray(repositories.id, parsedSnapshot.allowedRepositoryIds));
          const found = new Set(repoRows.map((r) => r.id));
          const missing = parsedSnapshot.allowedRepositoryIds.filter((id) => !found.has(id));
          if (missing.length > 0) {
            throw new ApiError(422, `Unknown repository id(s): ${missing.join(', ')}`);
          }
        }
        if (resolvedKind === 'implement' && parsedSnapshot.allowedRepositoryIds.length === 0) {
          throw new ApiError(409, 'An implementation work order requires at least one allowed repository');
        }
        const resolvedModelPolicy = await resolveModelPolicyForApproval(tx, {
          issueKey: issue.key,
          parentId: issue.parentId,
          kind: resolvedKind,
          snapshot: parsedSnapshot,
          allowMissingStrictPolicy: explicitSnapshot === undefined,
        });

        // Pin the newest guidance revision into the replacement snapshot
        // and run the same approval budget guard (5B) — before the old
        // order is superseded, so a refused revision leaves it intact.
        const pinnedGuidance = await loadLatestGuidance(tx, project.id);
        const effectiveSnapshot: WorkOrderSnapshot = {
          ...parsedSnapshot,
          ...(resolvedModelPolicy !== undefined ? { modelPolicy: resolvedModelPolicy } : {}),
          onPrMerged: project.onPrMerged,
          exclusions: parsedSnapshot.exclusions ?? [],
          projectGuidanceRevision: pinnedGuidance?.revision ?? null,
          projectGuidanceBodyMd: pinnedGuidance?.bodyMd ?? '',
        };
        await applyFactorySnapshotFields(tx, issue, effectiveSnapshot);
        assertSnapshotFitsBudget({
          snapshot: effectiveSnapshot,
          issueKey: issue.key,
          issueTitle: issue.title,
          repositoryLinesBytes: repositoryLinesBytes(repoRows, effectiveSnapshot),
          kind: resolvedKind,
        });

        const at = now();
        await endLiveWork(tx, order, at);
        await tx
          .update(workOrders)
          .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
          .where(eq(workOrders.id, orderId));
        await tx.insert(comments).values({
          issueId: issue.id,
          authorKind: 'user',
          bodyMd: feedbackMd,
        });
        // A human revision starts a new factory cycle cap, keyed by
        // source issue + scope version. Factory repair keeps the live
        // version so the counter can still reach the snapshotted cap.
        const nextScopeVersion = issue.scopeVersion + 1;
        await tx
          .update(issues)
          .set({ scopeVersion: nextScopeVersion })
          .where(eq(issues.id, issue.id));
        // Owner revise writes a comment and a new scope; managed
        // context readers must see that fact on the next poll.
        await bumpContext(tx, issue.id);
        const replacement = await insertApprovedOrder(
          tx,
          issue.id,
          issue.key,
          nextScopeVersion,
          resolvedKind,
          effectiveSnapshot,
          at,
          { supersedesOrderId: orderId },
        );
        await disposeReviewsForSourceOrderTx(tx, {
          sourceOrderId: orderId,
          at,
          actorKind: 'user',
          reason: 'source_superseded',
        });
        await insertWorkEvent(tx, {
          issueId: issue.id,
          orderId,
          supersedesOrderId: replacement.id,
          kind: 'order_superseded',
          at,
          actorKind: 'user',
          fromState: order.state,
          toState: 'superseded',
        });
        const result = await transitionIssue(tx, issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'todo',
          toAssigneeKind: 'agent',
          at,
          statusPayloadExtra: {
            workOrderId: replacement.id,
            supersedesOrderId: orderId,
            managedRevise: true,
          },
        });
        await recordFactIfNoop(
          tx,
          issue.id,
          issue.status,
          { workOrderId: replacement.id, supersedesOrderId: orderId, managedRevise: true },
          result.changed,
        );
        return { resultRef: `work_order:${replacement.id}`, value: replacement };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  async function loadIssueByRef(
    executor: ReceiptExecutor,
    resultRef: string,
  ): Promise<typeof issues.$inferSelect> {
    const match = /^issue:([1-9][0-9]*)$/.exec(resultRef);
    if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not an issue reference`);
    const [row] = await executor
      .select()
      .from(issues)
      .where(eq(issues.id, Number(match[1])))
      .limit(1);
    if (!row) throw new ApiError(409, 'Recorded issue no longer exists');
    return row;
  }

  /**
   * Managed parent acknowledgment (4C). A managed parent with children
   * is a planning container and is never schedulable. When every child
   * is done the parent rolls up automatically; acknowledgment remains
   * when any child was cancelled, when a parent was left open, or when
   * the owner reopened it. The owner names the exact current child ids
   * and explicitly acknowledges the cancelled subset; every child must
   * be terminal. All-cancelled children cancel the parent (cancellation
   * is offered, acceptance is not); any done child completes it.
   * Locks run project → parent → children in ascending id order.
   */
  async function acknowledgeChildren(
    issueId: number,
    ownerKey: string,
    requestId: string,
    input: AcknowledgeChildrenInput,
  ): Promise<AcknowledgeChildrenResult> {
    assertHumanOwner(ownerKey);
    const childIds = [...input.childIds].sort((a, b) => a - b);
    const cancelledChildIds = [...input.cancelledChildIds].sort((a, b) => a - b);
    if (childIds.length === 0) {
      throw new ApiError(400, 'childIds must name the exact current children');
    }

    const outcome = await withReceipt(
      db,
      {
        ownerKey,
        operation: 'acknowledge_children',
        requestId,
        input: { issueId, childIds, cancelledChildIds },
      },
      async (tx) => {
        const [peek] = await tx
          .select({ projectId: issues.projectId })
          .from(issues)
          .where(eq(issues.id, issueId))
          .limit(1);
        if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);
        await lockProjectRow(tx, peek.projectId);
        const parent = await lockIssueRow(tx, issueId);
        const [project] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, peek.projectId))
          .limit(1);
        if (!project) throw new ApiError(404, `Project ${peek.projectId} not found`);
        if (project.executionMode === 'legacy') {
          throw new ApiError(
            409,
            `Issue ${parent.key} is in a legacy project; legacy parents roll up automatically and need no acknowledgment`,
          );
        }
        if (parent.status === 'done' || parent.status === 'cancelled') {
          throw new ApiError(
            409,
            `Issue ${parent.key} is already ${parent.status}; its children were already acknowledged`,
          );
        }
        const live = await findLiveOrder(tx, issueId);
        if (live) {
          throw new ApiError(
            409,
            `Issue ${parent.key} has current work order ${live.id} (${live.state}); stop, cancel or supersede it before acknowledging children`,
          );
        }

        const childIdRows = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.parentId, issueId))
          .orderBy(issues.id);
        const currentIds = childIdRows.map((r) => r.id);
        if (currentIds.length === 0) {
          throw new ApiError(409, `Issue ${parent.key} has no sub-issues to acknowledge`);
        }
        const children: (typeof issues.$inferSelect)[] = [];
        for (const childId of currentIds) {
          children.push(await lockIssueRow(tx, childId));
        }
        if (JSON.stringify(childIds) !== JSON.stringify(currentIds)) {
          throw new ApiError(
            409,
            `childIds must be the exact current children of ${parent.key} (${currentIds.join(', ')}); re-read the issue before acknowledging`,
          );
        }
        const nonTerminal = children.filter(
          (c) => c.status !== 'done' && c.status !== 'cancelled',
        );
        if (nonTerminal.length > 0) {
          throw new ApiError(
            409,
            `Every child of ${parent.key} must be terminal before acknowledgment; still open: ${nonTerminal
              .map((c) => c.key)
              .join(', ')}`,
          );
        }
        const counts = countSubIssues(children.map((c) => c.status));
        const actualCancelled = children
          .filter((c) => c.status === 'cancelled')
          .map((c) => c.id)
          .sort((a, b) => a - b);
        if (JSON.stringify(cancelledChildIds) !== JSON.stringify(actualCancelled)) {
          throw new ApiError(
            409,
            `cancelledChildIds must explicitly acknowledge exactly the cancelled children of ${parent.key} (${actualCancelled.join(', ') || 'none'})`,
          );
        }

        const toStatus = counts.cancelled === counts.total ? 'cancelled' : 'done';
        const at = now();
        const result = await transitionIssue(tx, parent, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus,
          at,
          statusPayloadExtra: {
            managedParentAcknowledge: true,
            childIds: currentIds,
            cancelledChildIds: actualCancelled,
            doneCount: counts.done,
            cancelledCount: counts.cancelled,
          },
        });
        await recordFactIfNoop(
          tx,
          issueId,
          parent.status,
          { managedParentAcknowledge: true, childIds: currentIds },
          result.changed,
        );
        return { resultRef: `issue:${issueId}`, value: result.after };
      },
      loadIssueByRef,
    );

    const [fresh] = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    const childRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.parentId, issueId));
    const counts = countSubIssues(childRows.map((c) => c.status));
    return {
      issueId,
      issueStatus: fresh?.status ?? outcome.value.status,
      total: counts.total,
      done: counts.done,
      cancelled: counts.cancelled,
    };
  }

  async function markShipped(
    issueId: number,
    ownerKey: string,
    requestId: string,
  ): Promise<MarkShippedResult> {
    assertHumanOwner(ownerKey);
    await withReceipt(
      db,
      { ownerKey, operation: 'mark_shipped', requestId, input: { issueId } },
      async (tx) => {
        const [peek] = await tx.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, issueId)).limit(1);
        if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);
        await lockProjectRow(tx, peek.projectId);
        const issue = await lockIssueRow(tx, issueId);
        const [project] = await tx.select().from(projects).where(eq(projects.id, peek.projectId)).limit(1);
        if (!project) throw new ApiError(404, `Project ${peek.projectId} not found`);
        if (project.executionMode === 'legacy') {
          throw new ApiError(409, `Project ${project.keyPrefix} uses legacy execution; set the status directly`);
        }
        const shippable = await loadShippability(tx, issue);
        if (shippable.refusal !== null) throw new ApiError(409, shippable.refusal);
        const { liveOrder } = shippable;

        const at = now();
        // `superseded`, not `cancelled` or `accepted`: the work was neither
        // abandoned nor verified, so metrics count it as neither.
        if (liveOrder) {
          await endLiveWork(tx, liveOrder, at);
          await tx
            .update(workOrders)
            .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
            .where(eq(workOrders.id, liveOrder.id));
        }
        await bumpContext(tx, issueId);
        await transitionIssue(tx, issue, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'done',
          at,
          statusPayloadExtra: {
            markedShipped: true,
            pullRequests: shippable.pullRequests,
            ...(liveOrder ? { workOrderId: liveOrder.id } : {}),
          },
        });
        await maybeCompleteParent(tx, issue.parentId);
        if (liveOrder) {
          await disposeReviewsForSourceOrderTx(tx, {
            sourceOrderId: liveOrder.id,
            at,
            actorKind: 'user',
            reason: 'source_superseded',
          });
          await insertWorkEvent(tx, {
            issueId,
            orderId: liveOrder.id,
            kind: 'order_superseded',
            at,
            actorKind: 'user',
            reason: 'marked_shipped',
            fromState: liveOrder.state,
            toState: 'superseded',
          });
        }
        return { resultRef: `issue:${issueId}`, value: null };
      },
      async () => null,
    );
    return { issueId, issueStatus: 'done' };
  }

  return { approve, stop, cancel, retry, supersede, revise, acknowledgeChildren, markShipped };
}

/**
 * Hold a submitted source order for a human factory decision. The
 * issue stays in `review` so the hold is visible without accepting.
 */
export async function holdSourceOrderTx(
  tx: Executor,
  sourceOrderId: number,
  holdReason: 'factory_cycle_cap' | 'factory_review_inconclusive',
): Promise<void> {
  const { issue, order } = await lockWorkOrderContext(tx, sourceOrderId);
  if (order.state === 'held' && order.holdReason === holdReason) return;
  if (order.state !== 'submitted') {
    throw new ApiError(
      409,
      `Work order ${sourceOrderId} is ${order.state}; only a submitted source order can be held for ${holdReason}`,
    );
  }
  const at = new Date();
  await tx
    .update(workOrders)
    .set({ state: 'held', holdReason, retryAt: null })
    .where(eq(workOrders.id, sourceOrderId));
  await insertWorkEvent(tx, {
    issueId: issue.id,
    orderId: sourceOrderId,
    kind: 'order_held',
    at,
    actorKind: 'system',
    reason: holdReason,
    fromState: order.state,
    toState: 'held',
  });
  await bumpContext(tx, issue.id);
}

/**
 * Factory repair revision: copy the live snapshot, supersede the
 * submitted source order, and queue a replacement. The findings are not
 * copied anywhere: the replacement's context reads them from the decided
 * review request. Does not go through the human owner receipt path
 * and does not accept the delivery. A second call for an already
 * superseded source is a no-op so the same review cannot mint two
 * replacements.
 */
export async function reviseFromFactoryTx(
  tx: Executor,
  sourceOrderId: number,
): Promise<WorkOrder | null> {
  const { issue, order, project } = await lockWorkOrderContext(tx, sourceOrderId);
  if (order.state === 'superseded') return null;
  if (project.executionMode === 'legacy') {
    throw new ApiError(
      409,
      `Project ${project.keyPrefix} uses legacy execution; factory revision requires a managed project`,
    );
  }
  if (order.state !== 'submitted') {
    throw new ApiError(
      409,
      `Work order ${sourceOrderId} is ${order.state}; only a submitted delivery can be revised`,
    );
  }
  if (order.kind === 'review' || order.kind === 'refine' || order.kind === 'qa') {
    throw new ApiError(
      409,
      `Work order ${sourceOrderId} is a ${order.kind} order and cannot be factory-revised`,
    );
  }

  const at = new Date();
  await endLiveWorkTx(tx, order, at, 'system', 'source_superseded');
  await tx
    .update(workOrders)
    .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
    .where(eq(workOrders.id, sourceOrderId));

  const snapshot: WorkOrderSnapshot = { ...order.snapshot };
  let replacement: WorkOrder;
  try {
    const [inserted] = await tx
      .insert(workOrders)
      .values({
        issueId: issue.id,
        state: 'queued',
        kind: order.kind,
        scopeVersion: issue.scopeVersion,
        snapshot,
        approvedAt: at,
      })
      .returning();
    replacement = inserted;
  } catch (err) {
    const code =
      (err as { code?: unknown; cause?: { code?: unknown } })?.code ??
      (err as { cause?: { code?: unknown } })?.cause?.code;
    if (code === '23505') {
      throw new ApiError(
        409,
        `Issue ${issue.key} already has a current work order; stop, cancel or supersede it before approving new work`,
      );
    }
    throw err;
  }

  await insertWorkEvent(tx, {
    issueId: issue.id,
    orderId: replacement.id,
    supersedesOrderId: sourceOrderId,
    kind: 'order_approved',
    at,
    actorKind: 'system',
    toState: 'queued',
  });
  await bumpQueueRevision(tx, issue.projectId);
  await disposeReviewsForSourceOrderTx(tx, {
    sourceOrderId,
    at,
    actorKind: 'system',
    reason: 'source_superseded',
  });
  await insertWorkEvent(tx, {
    issueId: issue.id,
    orderId: sourceOrderId,
    supersedesOrderId: replacement.id,
    kind: 'order_superseded',
    at,
    actorKind: 'system',
    fromState: order.state,
    toState: 'superseded',
  });
  await transitionIssue(tx, issue, {
    actor: { kind: 'system' },
    cause: 'work_order',
    toStatus: 'todo',
    toAssigneeKind: 'agent',
    at,
    statusPayloadExtra: {
      workOrderId: replacement.id,
      supersedesOrderId: sourceOrderId,
      factoryRevise: true,
    },
  });
  await bumpContext(tx, issue.id);
  return replacement;
}
