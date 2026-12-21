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
import {
  workOrderSnapshotSchema,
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
 * caught so the issue row can still commit.
 */
export async function autoQueueIssueTx(tx: Executor, issueId: number): Promise<AutoQueueResult> {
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

  const live = await findLiveWorkOrderForIssue(tx, issueId);
  if (live) return { queued: true, orderId: live.id };

  if (project.executionMode !== 'managed') return { queued: false, orderId: null };
  const leftoverTodo = issue.status === 'todo' && issue.assigneeKind === 'agent';
  if (issue.status !== 'backlog' && !leftoverTodo) return { queued: false, orderId: null };
  if (await hasChild(tx, issueId)) return { queued: false, orderId: null };
  if (await isReviewIssue(tx, issueId)) return { queued: false, orderId: null };

  const [openQuestion] = await tx
    .select({ id: issueQuestions.id })
    .from(issueQuestions)
    .where(and(eq(issueQuestions.issueId, issueId), eq(issueQuestions.status, 'open')))
    .limit(1);
  if (openQuestion) return { queued: false, orderId: null };
  if ((await loadUnmetPredecessors(tx, issueId)).length > 0) {
    return { queued: false, orderId: null };
  }
  if ((await loadDuplicateCanonical(tx, issueId)) !== null) {
    return { queued: false, orderId: null };
  }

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
    .where(and(eq(issues.projectId, projectId), eq(issues.status, 'backlog')));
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
