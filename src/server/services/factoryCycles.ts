import { and, desc, eq, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { factoryCycles, workOrders } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { holdSourceOrderTx, reviseFromFactoryTx } from './workOrders.js';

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

  const cycleNumber = await nextCycleNumber(tx, sourceOrder.issueId, sourceOrder.scopeVersion);
  const cap = sourceOrder.snapshot.factoryCycleCap ?? 5;
  await tx.insert(factoryCycles).values({
    sourceIssueId: sourceOrder.issueId,
    scopeVersion: sourceOrder.scopeVersion,
    cycleNumber,
    deliveryId: args.deliveryId,
    reviewRequestId: args.reviewRequestId,
    state: cycleNumber >= cap ? 'held' : 'repairing',
  });
  if (cycleNumber >= cap) {
    await holdSourceOrderTx(tx, args.sourceOrderId, 'factory_cycle_cap');
    return;
  }
  await reviseFromFactoryTx(tx, args.sourceOrderId);
}
