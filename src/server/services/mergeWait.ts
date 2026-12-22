import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  deliveries,
  deliveryArtifacts,
  issues,
  projectFactoryProfiles,
  pullRequestMergeRequests,
  workOrders,
} from '../db/schema.js';

type Executor = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * A `pull_request_merge_requests` row with this outcome is not a merge
 * attempt: it records that the merge gate held for this head except that no
 * check had passed, so the owner can be told why nothing merged.
 */
const NO_CHECKS_OUTCOME = 'no_checks';

export async function recordNoChecksWait(
  executor: Executor,
  target: { pullRequestId: number; headSha: string },
  at: Date,
): Promise<void> {
  await executor
    .insert(pullRequestMergeRequests)
    .values({
      pullRequestId: target.pullRequestId,
      headSha: target.headSha,
      outcome: NO_CHECKS_OUTCOME,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing();
}

export async function clearNoChecksWait(
  executor: Executor,
  target: { pullRequestId: number; headSha: string },
): Promise<void> {
  await executor
    .delete(pullRequestMergeRequests)
    .where(
      and(
        eq(pullRequestMergeRequests.pullRequestId, target.pullRequestId),
        eq(pullRequestMergeRequests.headSha, target.headSha),
        eq(pullRequestMergeRequests.outcome, NO_CHECKS_OUTCOME),
      ),
    );
}

/** Which of these deliveries are waiting because no check passed on a claimed head. */
export async function loadNoChecksDeliveryIds(
  executor: Executor,
  deliveryIds: readonly number[],
): Promise<Set<number>> {
  if (deliveryIds.length === 0) return new Set();
  const rows = await executor
    .selectDistinct({ deliveryId: deliveries.id })
    .from(deliveries)
    .innerJoin(deliveryArtifacts, eq(deliveryArtifacts.deliveryId, deliveries.id))
    .innerJoin(
      pullRequestMergeRequests,
      and(
        eq(pullRequestMergeRequests.pullRequestId, deliveryArtifacts.pullRequestId),
        sql`${pullRequestMergeRequests.headSha} = lower(${deliveryArtifacts.headSha})`,
        eq(pullRequestMergeRequests.outcome, NO_CHECKS_OUTCOME),
      ),
    )
    .innerJoin(workOrders, eq(workOrders.id, deliveries.orderId))
    .innerJoin(issues, eq(issues.id, workOrders.issueId))
    // With auto-merge switched off the wait is the ordinary manual merge.
    .innerJoin(
      projectFactoryProfiles,
      and(
        eq(projectFactoryProfiles.projectId, issues.projectId),
        eq(projectFactoryProfiles.autoMerge, true),
      ),
    )
    .where(inArray(deliveries.id, [...deliveryIds]));
  return new Set(rows.map((row) => row.deliveryId));
}
