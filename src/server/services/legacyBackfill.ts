import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { issues, projects, workOrders } from '../db/schema.js';
import { autoQueueIssueTx } from './autoQueue.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';

/**
 * After the legacy→managed mode flip, convert leftover claim stamps and
 * queue backlog leaves that have never had a work order. Safe to run on
 * every boot: already-ordered issues, planning containers, and owner
 * supersede/cancel outcomes are left alone.
 */
export async function runLegacyBackfill(db: Db): Promise<void> {
  await db
    .update(projects)
    .set({ executionMode: 'managed' })
    .where(eq(projects.executionMode, 'legacy'));

  const projectRows = await db.select({ id: projects.id }).from(projects);
  for (const project of projectRows) {
    await db.transaction(async (tx) => {
      await lockProjectRow(tx, project.id);
      const issueRows = await tx
        .select()
        .from(issues)
        .where(eq(issues.projectId, project.id));
      for (const issue of issueRows) {
        const locked = await lockIssueRow(tx, issue.id);
        const hadClaim = locked.claimedAt !== null || locked.heartbeatAt !== null;
        if (hadClaim) {
          await tx
            .update(issues)
            .set({ claimedAt: null, heartbeatAt: null })
            .where(eq(issues.id, locked.id));
        }
        const [live] = await tx
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(
            and(
              eq(workOrders.issueId, locked.id),
              sql`${workOrders.state} NOT IN ('accepted', 'superseded', 'cancelled')`,
            ),
          )
          .limit(1);
        const [child] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.parentId, locked.id))
          .limit(1);
        if (
          !live &&
          child === undefined &&
          (locked.status === 'in_progress' || locked.status === 'blocked')
        ) {
          const [anyOrder] = await tx
            .select({ id: workOrders.id })
            .from(workOrders)
            .where(eq(workOrders.issueId, locked.id))
            .limit(1);
          // Only leftover claim-era rows with no order history are reset.
          // Owner moves on unordered or previously ordered issues must survive reboot.
          if (!anyOrder && hadClaim) {
            await transitionIssue(tx, locked, {
              actor: { kind: 'system' },
              cause: 'work_order',
              toStatus: 'backlog',
              toAssigneeKind: 'unassigned',
              at: new Date(),
              statusPayloadExtra: { legacyBackfill: true },
            });
          }
        }
      }
      const backlog = await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.projectId, project.id), eq(issues.status, 'backlog')));
      for (const row of backlog) {
        const [anyOrder] = await tx
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(eq(workOrders.issueId, row.id))
          .limit(1);
        if (anyOrder) continue;
        await autoQueueIssueTx(tx, row.id);
      }
    });
  }
}
