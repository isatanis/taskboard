import { and, desc, eq, inArray, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { comments, deliveries, factoryCycles, reviewRequests, workOrders } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { bumpContext } from './workContext.js';
import {
  holdSourceOrderTx,
  lockWorkOrderContext,
  reviseFromFactoryTx,
} from './workOrders.js';

type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export type FactoryReviewVerdict = 'pass' | 'changes_requested' | 'inconclusive';

async function nextCycleNumber(
  tx: Executor,
  sourceIssueId: number,
  scopeVersion: number,
): Promise<number> {
  const [latest] = await tx
    .select({ cycleNumber: factoryCycles.cycleNumber })
    .from(factoryCycles)
    .where(
      and(eq(factoryCycles.sourceIssueId, sourceIssueId), eq(factoryCycles.scopeVersion, scopeVersion)),
    )
    .orderBy(desc(factoryCycles.cycleNumber))
    .limit(1);
  return (latest?.cycleNumber ?? 0) + 1;
}

/**
 * Apply the factory outcome of a recorded independent-review verdict.
 * The verdict itself stays a fact; this function may revise or hold
 * the source order. `pass` never accepts the delivery.
 */
export async function applyFactoryReviewOutcomeTx(
  tx: Executor,
  args: {
    sourceOrderId: number;
    reviewRequestId: number;
    deliveryId: number;
    verdict: FactoryReviewVerdict;
  },
): Promise<void> {
  if (args.verdict === 'pass') return;

  const [sourceOrder] = await tx
    .select()
    .from(workOrders)
    .where(eq(workOrders.id, args.sourceOrderId))
    .limit(1);
  if (!sourceOrder) {
    throw new ApiError(404, `Work order ${args.sourceOrderId} not found`);
  }

  if (args.verdict === 'inconclusive') {
    await holdSourceOrderTx(tx, args.sourceOrderId, 'factory_review_inconclusive');
    return;
  }

  const [existing] = await tx
    .select({ id: factoryCycles.id })
    .from(factoryCycles)
    .where(
      or(
        eq(factoryCycles.deliveryId, args.deliveryId),
        eq(factoryCycles.reviewRequestId, args.reviewRequestId),
      ),
    )
    .limit(1);
  if (existing) return;

  const state = await openCycleTx(tx, sourceOrder, {
    deliveryId: args.deliveryId,
    reviewRequestId: args.reviewRequestId,
  });
  if (state === 'held') {
    await holdSourceOrderTx(tx, args.sourceOrderId, 'factory_cycle_cap');
    return;
  }
  await reviseFromFactoryTx(tx, args.sourceOrderId);
}

/**
 * Record the next factory cycle for a source order and report whether the
 * cycle cap sends it to a human hold instead of a repair.
 */
async function openCycleTx(
  tx: Executor,
  sourceOrder: typeof workOrders.$inferSelect,
  cycle: {
    deliveryId: number;
    reviewRequestId?: number;
    kind?: 'ci' | 'conflict';
    headSha?: string;
    repairFindings?: string[];
  },
): Promise<'repairing' | 'held'> {
  const cycleNumber = await nextCycleNumber(tx, sourceOrder.issueId, sourceOrder.scopeVersion);
  const cap = sourceOrder.snapshot.factoryCycleCap ?? 5;
  const state = cycleNumber >= cap ? 'held' : 'repairing';
  await tx.insert(factoryCycles).values({
    sourceIssueId: sourceOrder.issueId,
    scopeVersion: sourceOrder.scopeVersion,
    cycleNumber,
    deliveryId: cycle.deliveryId,
    reviewRequestId: cycle.reviewRequestId ?? null,
    state,
    kind: cycle.kind ?? 'review',
    headSha: cycle.headSha ?? null,
    repairFindings: cycle.repairFindings ?? [],
  });
  return state;
}

export type FactoryRepairOutcome = 'revised' | 'held' | 'skipped';

/**
 * Queue a factory repair for a delivery whose pull request failed CI or
 * cannot merge. Counts against the same cycle cap as review repairs and is
 * idempotent per (delivery, head SHA): once the source order is revised or
 * held, a redelivered trigger finds it no longer submitted and does nothing.
 */
export async function applyFactoryRepairTx(
  tx: Executor,
  args: {
    sourceOrderId: number;
    deliveryId: number;
    kind: 'ci' | 'conflict';
    headSha: string;
    findings: string[];
    comment: string;
    /** Skip while a reviewer holds this delivery, so the run is not thrown away. */
    unlessReviewRunning?: boolean;
  },
): Promise<FactoryRepairOutcome> {
  const { issue, order } = await lockWorkOrderContext(tx, args.sourceOrderId);
  if (order.state !== 'submitted') return 'skipped';
  const [latest] = await tx
    .select({ id: deliveries.id })
    .from(deliveries)
    .where(eq(deliveries.orderId, order.id))
    .orderBy(desc(deliveries.id))
    .limit(1);
  if (latest?.id !== args.deliveryId) return 'skipped';
  const [existing] = await tx
    .select({ id: factoryCycles.id })
    .from(factoryCycles)
    .where(eq(factoryCycles.deliveryId, args.deliveryId))
    .limit(1);
  if (existing) return 'skipped';
  if (args.unlessReviewRunning) {
    // Review acquisition takes the project lock held here, so none can start in between.
    const [running] = await tx
      .select({ id: reviewRequests.id })
      .from(reviewRequests)
      .innerJoin(workOrders, eq(workOrders.id, reviewRequests.reviewOrderId))
      .where(
        and(
          eq(reviewRequests.deliveryId, args.deliveryId),
          inArray(workOrders.state, ['running', 'waiting_answer']),
        ),
      )
      .limit(1);
    if (running) return 'skipped';
  }

  const state = await openCycleTx(tx, order, {
    deliveryId: args.deliveryId,
    kind: args.kind,
    headSha: args.headSha,
    repairFindings: args.findings,
  });
  await bumpContext(tx, issue.id);
  await tx.insert(comments).values({
    issueId: issue.id,
    authorKind: 'system',
    bodyMd: state === 'held' ? `${args.comment} Factory cycle cap reached; held for the owner.` : args.comment,
  });
  if (state === 'held') {
    await holdSourceOrderTx(tx, args.sourceOrderId, 'factory_cycle_cap');
    return 'held';
  }
  await reviseFromFactoryTx(tx, args.sourceOrderId);
  return 'revised';
}
