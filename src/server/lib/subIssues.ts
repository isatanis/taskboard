import { and, eq, notInArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { issues, projects, workOrders } from '../db/schema.js';
import {
  lockIssueRow,
  lockProjectRow,
  transitionIssue,
} from '../services/issueTransitions.js';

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

const ENDED_ORDER_STATES = ['accepted', 'superseded', 'cancelled'] as const;

/**
 * Parent rollup (TB-3 / TB-89): when a sub-issue becomes done and every
 * direct sub-issue of its parent is now done, move the parent to `done`
 * and record the system transition. Managed parents with any cancelled
 * sub-issue stay open for the explicit acknowledge-children step.
 * Idempotent: a parent already in a terminal state, with no sub-issues,
 * or with a live work order is left untouched, so repeated terminal
 * transitions on subs never duplicate the activity row.
 *
 * Concurrency: callers that can complete children hold the project lock
 * before their issue rows; this re-checks under the project lock and a
 * locked parent re-read, so two competing last-child completions produce
 * exactly one rollup. The move itself goes through the shared transition
 * helper, which clears any claim lease and withdraws an open question
 * instead of leaving them stranded on a done parent.
 *
 * The mode is re-read only after the project lock — the same lock the
 * mode switch takes — so a legacy→managed flip committing while the last
 * child completes cannot be followed by a rollup that ignores the new
 * managed cancelled-child rule.
 */
export async function maybeCompleteParent(
  executor: SubIssueExecutor,
  parentId: number | null | undefined,
): Promise<void> {
  if (parentId === null || parentId === undefined) return;
  const [peek] = await executor
    .select({ projectId: issues.projectId, status: issues.status })
    .from(issues)
    .where(eq(issues.id, parentId))
    .limit(1);
  if (!peek || peek.status === 'done' || peek.status === 'cancelled') return;

  await lockProjectRow(executor, peek.projectId);
  const [modeRow] = await executor
    .select({ executionMode: projects.executionMode })
    .from(projects)
    .where(eq(projects.id, peek.projectId))
    .limit(1);
  const managed = modeRow !== undefined && modeRow.executionMode !== 'legacy';
  const parent = await lockIssueRow(executor, parentId);
  if (parent.status === 'done' || parent.status === 'cancelled') return;

  const [live] = await executor
    .select({ id: workOrders.id })
    .from(workOrders)
    .where(
      and(
        eq(workOrders.issueId, parentId),
        notInArray(workOrders.state, [...ENDED_ORDER_STATES]),
      ),
    )
    .limit(1);
  if (live) return;

  const subs = await executor
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.parentId, parentId));
  if (subs.length === 0) return;
  if (managed) {
    if (!subs.every((s) => s.status === 'done')) return;
  } else if (!subs.every((s) => s.status === 'done' || s.status === 'cancelled')) {
    return;
  }

  await transitionIssue(executor, parent, {
    actor: { kind: null },
    cause: 'sub_issue_rollup',
    toStatus: 'done',
    at: new Date(),
    statusPayloadExtra: { reason: 'sub_issues_completed', system: true },
  });
}
