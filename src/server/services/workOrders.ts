import { and, eq, inArray, notInArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  issues,
  issueQuestions,
  projects,
  repositories,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import {
  ownerKeySchema,
  workOrderSnapshotSchema,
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
    snapshot: WorkOrderSnapshot,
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
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

const ENDED_STATES: readonly WorkOrder['state'][] = ['accepted', 'superseded', 'cancelled'];

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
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
 * Managed lifecycle mutations (2B, service-level only — no REST/MCP
 * surface until 4C). Human identity arrives as an owner key derived by
 * the session adapter (`user:<id>`); token owners are refused (403) —
 * approval is never a machine act. Every mutation runs through
 * `withReceipt` (exactly-once per owner/operation/request UUID) and
 * takes locks in CONTRACT order: project row first, then issue, order,
 * run, question. The snapshot is parsed on write and never updated;
 * scope changes supersede the order and approve a fresh one.
 */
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

  /** End any live run and retire any open question for this order's issue. */
  async function endLiveWork(tx: Executor, order: WorkOrder, at: Date): Promise<void> {
    await tx
      .update(agentRuns)
      .set({ state: 'cancelled', finishedAt: at })
      .where(and(eq(agentRuns.orderId, order.id), eq(agentRuns.state, 'running')));
    await tx
      .update(issueQuestions)
      .set({ status: 'withdrawn' })
      .where(and(eq(issueQuestions.issueId, order.issueId), eq(issueQuestions.status, 'open')));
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

  async function approve(
    issueId: number,
    expectedScopeVersion: number,
    snapshot: WorkOrderSnapshot,
    ownerKey: string,
    requestId: string,
    kind?: WorkOrderKind,
  ): Promise<WorkOrder> {
    assertHumanOwner(ownerKey);
    const parsed = workOrderSnapshotSchema.safeParse(snapshot);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const parsedSnapshot = parsed.data;
    const resolvedKind: WorkOrderKind =
      kind ?? (parsedSnapshot.allowedRepositoryIds.length > 0 ? 'implement' : 'research');

    const outcome = await withReceipt(
      db,
      {
        ownerKey,
        operation: 'approve_work_order',
        requestId,
        input: { issueId, expectedScopeVersion, kind: resolvedKind, snapshot: parsedSnapshot },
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
        if (parsedSnapshot.allowedRepositoryIds.length > 0) {
          const rows = await tx
            .select({ id: repositories.id })
            .from(repositories)
            .where(inArray(repositories.id, parsedSnapshot.allowedRepositoryIds));
          const found = new Set(rows.map((r) => r.id));
          const missing = parsedSnapshot.allowedRepositoryIds.filter((id) => !found.has(id));
          if (missing.length > 0) {
            throw new ApiError(422, `Unknown repository id(s): ${missing.join(', ')}`);
          }
        }

        const at = now();
        // Snapshot the approved `onPrMerged` policy (4B): the caller's
        // explicit value when present, otherwise the project's policy
        // in force at approval. Stored once and never updated, so a
        // later project policy change can tighten auto-acceptance but
        // never silently relax what was approved.
        const effectiveSnapshot: WorkOrderSnapshot = {
          ...parsedSnapshot,
          onPrMerged: parsedSnapshot.onPrMerged ?? project.onPrMerged,
        };
        let order: WorkOrder;
        try {
          const [inserted] = await tx
            .insert(workOrders)
            .values({
              issueId,
              state: 'queued',
              kind: resolvedKind,
              scopeVersion: issue.scopeVersion,
              snapshot: effectiveSnapshot,
              approvedAt: at,
            })
            .returning();
          order = inserted;
        } catch (err) {
          const code = (err as { code?: unknown; cause?: { code?: unknown } })?.code
            ?? (err as { cause?: { code?: unknown } })?.cause?.code;
          if (code === '23505') {
            throw new ApiError(409, `Issue ${issue.key} already has a current work order; stop, cancel or supersede it before approving new work`);
          }
          throw err;
        }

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
        const { issue, order } = await lockOrderContext(tx, orderId);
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
        const { issue, order } = await lockOrderContext(tx, orderId);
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
        return { resultRef: `work_order:${orderId}`, value: updated };
      },
      loadOrderByRef,
    );
    return outcome.value;
  }

  return { approve, stop, cancel, retry, supersede };
}
