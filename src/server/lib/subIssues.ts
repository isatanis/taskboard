import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { activities, issues } from '../db/schema.js';

/** Minimal executor surface shared by the Db and a transaction handle. */
export type SubIssueExecutor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export interface SubIssueCounts {
  total: number;
  done: number;
  cancelled: number;
}

export function countSubIssues(
  statuses: readonly string[],
): SubIssueCounts {
  return {
    total: statuses.length,
    done: statuses.filter((s) => s === 'done').length,
    cancelled: statuses.filter((s) => s === 'cancelled').length,
  };
}

/**
 * Parent rollup (TB-3): when every direct sub-issue is terminal (`done` or
 * `cancelled`), move the parent to `done` and record the system transition.
 * Idempotent: a parent already in a terminal state (including manually
 * completed) or with no sub-issues is left untouched, so repeated terminal
 * transitions on subs never duplicate the activity row.
 */
export async function maybeCompleteParent(
  executor: SubIssueExecutor,
  parentId: number | null | undefined,
): Promise<void> {
  if (parentId === null || parentId === undefined) return;
  const [parent] = await executor
    .select({ id: issues.id, status: issues.status })
    .from(issues)
    .where(eq(issues.id, parentId))
    .limit(1);
  if (!parent || parent.status === 'done' || parent.status === 'cancelled') return;

  const subs = await executor
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.parentId, parentId));
  if (subs.length === 0) return;
  if (!subs.every((s) => s.status === 'done' || s.status === 'cancelled')) return;

  const [updated] = await executor
    .update(issues)
    .set({ status: 'done' })
    .where(
      and(
        eq(issues.id, parentId),
        inArray(issues.status, ['backlog', 'todo', 'in_progress', 'blocked', 'review']),
      ),
    )
    .returning({ id: issues.id });
  if (!updated) return;
  await executor.insert(activities).values({
    issueId: parentId,
    kind: 'status_changed',
    payload: { from: parent.status, to: 'done', reason: 'sub_issues_completed', system: true },
  });
}
