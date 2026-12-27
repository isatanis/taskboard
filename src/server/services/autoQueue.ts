import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  comments,
  issueLinks,
  issueQuestions,
  issues,
  projectFactoryProfiles,
  projects,
  qaRequests,
  repositories,
  reviewRequests,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  applyFactorySnapshotFields,
  assertSnapshotFitsBudget,
  deriveSnapshotForIssue,
  repositoryLinesBytes,
} from './workOrders.js';
import {
  findLiveWorkOrderForIssue,
  loadDuplicateCanonical,
  loadUnmetPredecessors,
} from './issueLinks.js';
import { bumpQueueRevision, lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { insertWorkEvent } from './workEvents.js';
import { loadLatestGuidance } from './projects.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import {
  ownerKeySchema,
  workOrderSnapshotSchema,
  type IssueStatus,
  type WorkOrderKind,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

async function execSql(tx: Executor, statement: ReturnType<typeof sql>): Promise<void> {
  await (tx as unknown as Pick<Db, 'execute'>).execute(statement);
}

const RELEASABLE_PARENT_STATES = ['queued', 'retry_wait'] as const;

export interface AutoQueueResult {
  queued: boolean;
  orderId: number | null;
}

export type AutoQueueBlock =
  | { kind: 'live_order' }
  | { kind: 'project_paused' }
  | { kind: 'project_not_managed' }
  | { kind: 'wrong_status'; status: string }
  | { kind: 'has_sub_issues' }
  | { kind: 'review_or_qa' }
  | { kind: 'open_question' }
  | { kind: 'unfinished_prerequisites'; keys: string[] }
  | { kind: 'duplicate'; key: string };

export type AutoQueueEligibility =
  | { status: 'already_queued'; orderId: number }
  | { status: 'eligible' }
  | { status: 'ineligible'; block: AutoQueueBlock };

type IssueRow = typeof issues.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type WorkOrderRow = typeof workOrders.$inferSelect;

const QUEUE_STATUS_LABELS: Record<IssueStatus, string> = {
  backlog: 'backlog',
  todo: 'to do',
  in_progress: 'in progress',
  blocked: 'blocked',
  review: 'review',
  done: 'done',
  cancelled: 'cancelled',
};

function queueStatusLabel(status: string): string {
  if (Object.hasOwn(QUEUE_STATUS_LABELS, status)) {
    return QUEUE_STATUS_LABELS[status as IssueStatus];
  }
  return status.replaceAll('_', ' ');
}

export function autoQueueBlockedReasonText(block: AutoQueueBlock): string {
  switch (block.kind) {
    case 'live_order':
      return 'This issue already has a current work order.';
    case 'project_paused':
      return 'This project is paused, so this issue cannot be queued until you resume agent work.';
    case 'project_not_managed':
      return 'This project is not managed, so this issue cannot be queued for an agent.';
    case 'wrong_status':
      return block.status === 'cancelled'
        ? 'Move this issue to Backlog first.'
        : `Cannot queue: this issue is ${queueStatusLabel(block.status)}.`;
    case 'has_sub_issues':
      return 'Cannot queue: this issue has sub-issues.';
    case 'review_or_qa':
      return 'Cannot queue: review and QA steps are not queued this way.';
    case 'open_question':
      return 'Cannot queue while a question is waiting for your answer.';
    case 'unfinished_prerequisites':
      return `Cannot queue until these prerequisites are done: ${block.keys.join(', ')}.`;
    case 'duplicate':
      return `Cannot queue: this issue is a duplicate of ${block.key}.`;
  }
}

/**
 * The same eligibility rules `autoQueueIssueTx` uses. Callers that already
 * hold the project and issue locks pass those rows so the check and the
 * later queue share one snapshot.
 */
export async function evaluateAutoQueueEligibilityTx(
  tx: Executor,
  issue: IssueRow,
  project: ProjectRow,
): Promise<AutoQueueEligibility> {
  const live = await findLiveWorkOrderForIssue(tx, issue.id);
  if (live) return { status: 'already_queued', orderId: live.id };

  if (project.executionMode === 'paused') {
    return { status: 'ineligible', block: { kind: 'project_paused' } };
  }
  if (project.executionMode !== 'managed') {
    return { status: 'ineligible', block: { kind: 'project_not_managed' } };
  }
  const leftoverTodo = issue.status === 'todo' && issue.assigneeKind === 'agent';
  if (issue.status !== 'backlog' && !leftoverTodo) {
    return { status: 'ineligible', block: { kind: 'wrong_status', status: issue.status } };
  }
  if (await hasChild(tx, issue.id)) {
    return { status: 'ineligible', block: { kind: 'has_sub_issues' } };
  }
  if (issue.kind !== 'task' || (await isReviewIssue(tx, issue.id))) {
    return { status: 'ineligible', block: { kind: 'review_or_qa' } };
  }

  const [openQuestion] = await tx
    .select({ id: issueQuestions.id })
    .from(issueQuestions)
    .where(and(eq(issueQuestions.issueId, issue.id), eq(issueQuestions.status, 'open')))
    .limit(1);
  if (openQuestion) return { status: 'ineligible', block: { kind: 'open_question' } };

  const unmet = await loadUnmetPredecessors(tx, issue.id);
  if (unmet.length > 0) {
    return {
      status: 'ineligible',
      block: { kind: 'unfinished_prerequisites', keys: unmet.map((row) => row.key) },
    };
  }
  const duplicate = await loadDuplicateCanonical(tx, issue.id);
  if (duplicate !== null) {
    return { status: 'ineligible', block: { kind: 'duplicate', key: duplicate.key } };
  }
  return { status: 'eligible' };
}

function assertHumanOwner(ownerKey: string): void {
  const parsed = ownerKeySchema.safeParse(ownerKey);
  if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
  if (!parsed.data.startsWith('user:')) {
    throw new ApiError(403, 'Queueing an issue for an agent requires a human user');
  }
}

async function loadOrderByRef(executor: ReceiptExecutor, resultRef: string): Promise<WorkOrderRow> {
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

/**
 * Owner re-queue of one issue. Rechecks eligibility under the project
 * and issue locks, then creates at most one live order through
 * `autoQueueIssueTx`. Derivation failures surface to the owner.
 */
export async function queueIssueForOwner(
  db: Db,
  issueId: number,
  ownerKey: string,
  requestId: string,
): Promise<WorkOrderRow> {
  assertHumanOwner(ownerKey);
  const outcome = await withReceipt(
    db,
    { ownerKey, operation: 'queue_issue', requestId, input: { issueId } },
    async (tx) => {
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1);
      if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);
      await lockProjectRow(tx, peek.projectId);
      const issue = await lockIssueRow(tx, issueId);
      const [project] = await tx.select().from(projects).where(eq(projects.id, peek.projectId)).limit(1);
      if (!project) throw new ApiError(404, `Project ${peek.projectId} not found`);

      const eligibility = await evaluateAutoQueueEligibilityTx(tx, issue, project);
      if (eligibility.status === 'already_queued') {
        throw new ApiError(
          409,
          `Issue ${issue.key} already has current work order ${eligibility.orderId}`,
        );
      }
      if (eligibility.status === 'ineligible') {
        throw new ApiError(409, autoQueueBlockedReasonText(eligibility.block));
      }

      const result = await autoQueueIssueTx(tx, issueId, { onDerivationFailure: 'throw' });
      if (result.orderId === null) {
        throw new ApiError(409, `Issue ${issue.key} could not be queued`);
      }
      const [order] = await tx.select().from(workOrders).where(eq(workOrders.id, result.orderId)).limit(1);
      if (!order) throw new ApiError(409, 'Queued work order no longer exists');
      return { resultRef: `work_order:${order.id}`, value: order };
    },
    loadOrderByRef,
  );
  return outcome.value;
}

async function isReviewIssue(tx: Executor, issueId: number): Promise<boolean> {
  const [row] = await tx
    .select({ id: reviewRequests.id })
    .from(reviewRequests)
    .where(eq(reviewRequests.reviewIssueId, issueId))
    .limit(1);
  if (row !== undefined) return true;
  const [qaRow] = await tx
    .select({ id: qaRequests.id })
    .from(qaRequests)
    .where(eq(qaRequests.qaIssueId, issueId))
    .limit(1);
  return qaRow !== undefined;
}

/** Refine order shape: a read-only run whose only artifact is the proposal report. */
const REFINE_ARTIFACT_ROLES: WorkOrderSnapshot['requiredArtifactRoles'] = [
  { role: 'proposal', kind: 'report' },
];

/**
 * Issues that already had implement/research work predate refine-first
 * (or were refined manually); re-queuing them must not start a refine.
 */
async function hasImplementationHistory(tx: Executor, issueId: number): Promise<boolean> {
  const [row] = await tx
    .select({ id: workOrders.id })
    .from(workOrders)
    .where(and(eq(workOrders.issueId, issueId), inArray(workOrders.kind, ['implement', 'research'])))
    .limit(1);
  return row !== undefined;
}

async function hasChild(tx: Executor, issueId: number): Promise<boolean> {
  const [row] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(eq(issues.parentId, issueId))
    .limit(1);
  return row !== undefined;
}

async function recordQueueFailure(tx: Executor, issueId: number, message: string): Promise<void> {
  await tx.insert(comments).values({
    issueId,
    authorKind: 'system',
    bodyMd: `Automatic queue failed: ${message}`,
  });
}

/**
 * Queue one eligible backlog leaf. Idempotent when a live order already
 * exists. Ineligible issues are left unchanged. Derivation failures are
 * caught so the issue row can still commit, unless the owner asked to
 * see them.
 */
export async function autoQueueIssueTx(
  tx: Executor,
  issueId: number,
  opts?: { onDerivationFailure?: 'comment' | 'throw' },
): Promise<AutoQueueResult> {
  const [peek] = await tx
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(eq(issues.id, issueId))
    .limit(1);
  if (!peek) return { queued: false, orderId: null };

  await lockProjectRow(tx, peek.projectId);
  const issue = await lockIssueRow(tx, issueId);
  const [project] = await tx.select().from(projects).where(eq(projects.id, peek.projectId)).limit(1);
  if (!project) return { queued: false, orderId: null };

  const eligibility = await evaluateAutoQueueEligibilityTx(tx, issue, project);
  if (eligibility.status === 'already_queued') {
    return { queued: true, orderId: eligibility.orderId };
  }
  if (eligibility.status === 'ineligible') return { queued: false, orderId: null };

  const leftoverTodo = issue.status === 'todo' && issue.assigneeKind === 'agent';

  await execSql(tx, sql`savepoint auto_queue`);
  try {
    const derived = await deriveSnapshotForIssue(tx, issue);
    const [profile] = await tx
      .select()
      .from(projectFactoryProfiles)
      .where(eq(projectFactoryProfiles.projectId, project.id))
      .limit(1);
    // Refine first, but only where a refine policy can be named: refine
    // orders need an explicit model policy, so a profile with neither
    // `refineModelPolicy` nor `defaultModelPolicy` implements directly.
    // Sub-issues are never refined (a proposal cannot nest below one).
    const refinePolicy = profile?.refineModelPolicy ?? profile?.defaultModelPolicy ?? null;
    const refineFirst =
      profile !== undefined &&
      refinePolicy !== null &&
      issue.refinedAt === null &&
      issue.parentId === null &&
      !(await hasImplementationHistory(tx, issueId));
    const kind: WorkOrderKind = refineFirst ? 'refine' : derived.kind;
    const pinnedGuidance = await loadLatestGuidance(tx, project.id);
    const snapshot: WorkOrderSnapshot = {
      ...derived.snapshot,
      ...(refineFirst
        ? { requiredArtifactRoles: REFINE_ARTIFACT_ROLES, modelPolicy: refinePolicy }
        : profile?.defaultModelPolicy &&
            !(issue.parentId !== null && profile.defaultModelPolicy.mode === 'allowed')
          ? { modelPolicy: profile.defaultModelPolicy }
          : {}),
      // Factory profiles own the independent-review default. Projects
      // without a profile keep the managed-queue default of false.
      requiresIndependentReview: refineFirst
        ? false
        : (profile?.requiresIndependentReview ?? false),
      onPrMerged: project.onPrMerged,
      exclusions: derived.snapshot.exclusions ?? [],
      projectGuidanceRevision: pinnedGuidance?.revision ?? null,
      projectGuidanceBodyMd: pinnedGuidance?.bodyMd ?? '',
    };
    await applyFactorySnapshotFields(tx, issue, snapshot);
    const parsedSnapshot = workOrderSnapshotSchema.safeParse(snapshot);
    if (!parsedSnapshot.success) {
      throw new ApiError(400, parsedSnapshot.error.issues[0]?.message ?? 'Invalid work snapshot');
    }
    const approvedSnapshot = parsedSnapshot.data;

    let repoRows: { id: number; slug: string; folderHint: string | null; defaultBranch: string }[] =
      [];
    if (approvedSnapshot.allowedRepositoryIds.length > 0) {
      repoRows = await tx
        .select({
          id: repositories.id,
          slug: repositories.slug,
          folderHint: repositories.folderHint,
          defaultBranch: repositories.defaultBranch,
        })
        .from(repositories)
        .where(inArray(repositories.id, approvedSnapshot.allowedRepositoryIds));
    }

    let holdForBudget = false;
    try {
      assertSnapshotFitsBudget({
        snapshot: approvedSnapshot,
        issueKey: issue.key,
        issueTitle: issue.title,
        repositoryLinesBytes: repositoryLinesBytes(repoRows, approvedSnapshot),
        kind,
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONTEXT_BUDGET_EXCEEDED') {
        holdForBudget = true;
      } else {
        throw err;
      }
    }

    const at = new Date();
    const [order] = await tx
      .insert(workOrders)
      .values({
        issueId,
        state: holdForBudget ? 'held' : 'queued',
        kind,
        scopeVersion: issue.scopeVersion,
        snapshot: approvedSnapshot,
        approvedAt: at,
        holdReason: holdForBudget ? 'context_budget_exceeded' : null,
      })
      .returning();
    await insertWorkEvent(tx, {
      issueId,
      orderId: order!.id,
      kind: holdForBudget ? 'order_held' : 'order_approved',
      at,
      actorKind: 'system',
      reason: holdForBudget ? 'context_budget_exceeded' : null,
      toState: holdForBudget ? 'held' : 'queued',
    });
    await transitionIssue(tx, issue, {
      actor: { kind: 'system' },
      cause: 'work_order',
      toStatus: holdForBudget ? 'blocked' : leftoverTodo ? 'todo' : 'backlog',
      toAssigneeKind: 'agent',
      at,
      statusPayloadExtra: { workOrderId: order!.id, autoQueued: true },
    });
    await bumpQueueRevision(tx, project.id);
    await execSql(tx, sql`release savepoint auto_queue`);
    return { queued: !holdForBudget, orderId: order!.id };
  } catch (err) {
    await execSql(tx, sql`rollback to savepoint auto_queue`);
    const message = err instanceof Error ? err.message : 'snapshot derivation failed';
    if (opts?.onDerivationFailure === 'throw') {
      throw err instanceof ApiError ? err : new ApiError(409, message);
    }
    await recordQueueFailure(tx, issueId, message);
    return { queued: false, orderId: null };
  }
}

/** Queue dependents that became eligible after a predecessor finished. */
export async function autoQueueDependentsTx(tx: Executor, predecessorId: number): Promise<void> {
  const dependents = await tx
    .select({ id: issueLinks.targetId })
    .from(issueLinks)
    .where(and(eq(issueLinks.sourceId, predecessorId), eq(issueLinks.kind, 'blocks')));
  for (const dependent of dependents) {
    await autoQueueIssueTx(tx, dependent.id);
  }
}

/**
 * A queued parent becoming a planning container must leave the queue.
 * Running or otherwise live work still refuses the conversion.
 */
export async function releaseQueuedParentForContainerTx(
  tx: Executor,
  parent: typeof issues.$inferSelect,
): Promise<void> {
  const live = await findLiveWorkOrderForIssue(tx, parent.id);
  if (!live) return;
  const [running] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.issueId, parent.id), eq(agentRuns.state, 'running')))
    .limit(1);
  if (
    running ||
    !(RELEASABLE_PARENT_STATES as readonly string[]).includes(live.state)
  ) {
    throw new ApiError(
      409,
      `Issue ${parent.key} has a current approved work order (${live.state}) and cannot become a planning container; stop, cancel or supersede it before attaching sub-issues`,
    );
  }
  const at = new Date();
  await tx
    .update(workOrders)
    .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
    .where(eq(workOrders.id, live.id));
  await insertWorkEvent(tx, {
    issueId: parent.id,
    orderId: live.id,
    kind: 'order_superseded',
    at,
    actorKind: 'system',
    fromState: live.state,
    toState: 'superseded',
    reason: 'became_container',
  });
  await tx.insert(activities).values({
    issueId: parent.id,
    kind: 'status_changed',
    actorKind: 'system',
    payload: {
      from: parent.status,
      to: parent.status,
      workOrderId: live.id,
      autoQueueReleased: true,
    },
  });
  await bumpQueueRevision(tx, parent.projectId);
}

export async function liveOrderIsQueuedEditable(tx: Executor, issueId: number): Promise<boolean> {
  const live = await findLiveWorkOrderForIssue(tx, issueId);
  if (!live) return true;
  if (live.state !== 'queued' && live.state !== 'retry_wait') return false;
  const [running] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.issueId, issueId), eq(agentRuns.state, 'running')))
    .limit(1);
  return running === undefined;
}

export async function requeueIssueTx(tx: Executor, issueId: number): Promise<void> {
  const live = await findLiveWorkOrderForIssue(tx, issueId);
  if (live && (live.state === 'queued' || live.state === 'retry_wait')) {
    const [running] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.issueId, issueId), eq(agentRuns.state, 'running')))
      .limit(1);
    if (!running) {
      const at = new Date();
      await tx
        .update(workOrders)
        .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
        .where(eq(workOrders.id, live.id));
      await insertWorkEvent(tx, {
        issueId,
        orderId: live.id,
        kind: 'order_superseded',
        at,
        actorKind: 'system',
        fromState: live.state,
        toState: 'superseded',
        reason: 'scope_changed',
      });
    }
  }
  await autoQueueIssueTx(tx, issueId);
}

export async function autoQueueProjectBacklogTx(tx: Executor, projectId: number): Promise<void> {
  const rows = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(eq(issues.projectId, projectId), eq(issues.status, 'backlog'), eq(issues.kind, 'task')),
    );
  for (const row of rows) {
    const [anyOrder] = await tx
      .select({ id: workOrders.id })
      .from(workOrders)
      .where(eq(workOrders.issueId, row.id))
      .limit(1);
    if (anyOrder) continue;
    await autoQueueIssueTx(tx, row.id);
  }
}
