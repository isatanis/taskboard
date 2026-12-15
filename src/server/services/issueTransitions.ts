import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { activities, issues, issueQuestions, projects } from '../db/schema.js';
import { agentTokenAttribution, type AgentTokenActor } from '../lib/attribution.js';
import { ApiError } from '../lib/errors.js';
import type { AssigneeKind, AuthorKind, IssueStatus } from '../../shared/contracts.js';

export type IssueRow = typeof issues.$inferSelect;

/** Minimal executor surface shared by the Db and a transaction handle. */
export type TransitionExecutor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/**
 * Who caused a transition. `kind: null` preserves the legacy activity
 * `actor_kind` for system writers (automations, PR merge, parent rollup,
 * question block/answer) whose rows historically carry no inbox actor;
 * MCP token metadata rides in the payload only, never as an actor change.
 */
export interface IssueTransitionActor {
  kind: AuthorKind | null;
  token?: AgentTokenActor;
}

/**
 * Why a transition happens. The cause drives open-question handling:
 * automations never move past an open decision, system transitions that
 * retire the block withdraw the question, and manual moves only withdraw
 * on a terminal status (a manual move to todo must not bypass answering).
 */
export type IssueTransitionCause =
  | 'claim'
  | 'manual'
  | 'automation'
  | 'pr_merge'
  | 'sub_issue_rollup'
  | 'question_block'
  | 'question_answer'
  // Managed work-order lifecycle moves (2B: approve/stop/retry/cancel/
  // supersede). Like `manual`, only a terminal move withdraws an open
  // question inside the helper; callers that must retire a question on a
  // non-terminal stop/supersede do so explicitly under their own locks.
  | 'work_order';

export interface IssueTransitionRequest {
  actor: IssueTransitionActor;
  cause: IssueTransitionCause;
  /** Desired status; omitted means "keep the locked row's status". */
  toStatus?: IssueStatus;
  /** Desired assignee; omitted means "keep the locked row's assignee". */
  toAssigneeKind?: AssigneeKind;
  /** Transaction time, read by the caller after its locks. */
  at: Date;
  /**
   * Only an accepted `claim_issue` may stamp the lease. Every other
   * writer that leaves `in_progress`, leaves agent assignment, changes
   * assignment, or newly enters `in_progress` clears both stamps — a
   * manual or automation move into `in_progress` is not a lease.
   */
  stampClaim?: boolean;
  /** When set, a locked row in any other status makes this a no-op. */
  expectedStatus?: IssueStatus;
  /**
   * Extra `status_changed` payload fields, inserted between `from`/`to`
   * and any token attribution exactly as the legacy writers built them
   * (e.g. `reclaimed`, rollup `reason`/`system`, `questionId`).
   */
  statusPayloadExtra?: Record<string, unknown>;
}

export interface IssueTransitionResult {
  before: IssueRow;
  after: IssueRow;
  /** Status, assignee, or lease stamps actually changed (update applied). */
  changed: boolean;
  statusChanged: boolean;
  assigneeChanged: boolean;
  /** Open question closed as `withdrawn` by this transition, if any. */
  withdrawnQuestionId: number | null;
  /** Automation guard: transition skipped because a question is open. */
  skippedOpenQuestion: boolean;
}

const TERMINAL_STATUSES: readonly IssueStatus[] = ['done', 'cancelled'];

function sameStamp(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === b;
  return a.getTime() === b.getTime();
}

/**
 * Lock one project row `FOR UPDATE`. Hierarchy-affecting writers take the
 * project lock before any issue row so competing child completions (and
 * the parent rollup they trigger) serialize per project instead of racing
 * on the parent. Lock order everywhere: project → issue → question.
 */
export async function lockProjectRow(
  executor: TransitionExecutor,
  projectId: number,
): Promise<void> {
  const [row] = await executor
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('update')
    .limit(1);
  if (!row) throw new ApiError(404, `Project ${projectId} not found`);
}

/** Lock several project rows in ascending id order (deterministic order). */
export async function lockProjectRows(
  executor: TransitionExecutor,
  projectIds: readonly number[],
): Promise<void> {
  const ordered = [...new Set(projectIds)].sort((a, b) => a - b);
  for (const projectId of ordered) {
    await lockProjectRow(executor, projectId);
  }
}

/**
 * The single lifecycle-transition writer. Callers own the transaction and
 * pass an issue row they have already locked (plus, for hierarchy
 * rollups, the project lock taken beforehand); this re-reads the row
 * under lock, applies the desired status/assignment and the lease rules,
 * records the `status_changed` activity, and returns before/after facts.
 * It never opens a transaction, fires automations, or calls other
 * services — post-commit rule events stay the caller's job, fired once.
 * A no-op (nothing changes, expected-state mismatch, or the automation
 * open-question guard) writes no row and no fictitious activity.
 */
export async function transitionIssue(
  executor: TransitionExecutor,
  lockedIssue: Pick<IssueRow, 'id'>,
  request: IssueTransitionRequest,
): Promise<IssueTransitionResult> {
  const [before] = await executor
    .select()
    .from(issues)
    .where(eq(issues.id, lockedIssue.id))
    .for('update')
    .limit(1);
  if (!before) throw new ApiError(404, `Issue ${lockedIssue.id} not found`);

  const noop = (extra: Partial<IssueTransitionResult>): IssueTransitionResult => ({
    before,
    after: before,
    changed: false,
    statusChanged: false,
    assigneeChanged: false,
    withdrawnQuestionId: null,
    skippedOpenQuestion: false,
    ...extra,
  });

  if (request.expectedStatus !== undefined && before.status !== request.expectedStatus) {
    return noop({});
  }

  // Lock the open question after the issue row (the one consistent order)
  // so an answer racing this transition serializes instead of interleaving.
  const [openQuestion] = await executor
    .select({ id: issueQuestions.id })
    .from(issueQuestions)
    .where(
      and(eq(issueQuestions.issueId, before.id), eq(issueQuestions.status, 'open')),
    )
    .for('update')
    .limit(1);

  const toStatus = request.toStatus ?? before.status;
  const toAssigneeKind = request.toAssigneeKind ?? before.assigneeKind;
  const statusChanged = toStatus !== before.status;
  const assigneeChanged = toAssigneeKind !== before.assigneeKind;

  // An automation must never move an issue past an open human decision.
  if (request.cause === 'automation' && openQuestion !== undefined && statusChanged) {
    return noop({ skippedOpenQuestion: true });
  }

  let claimedAt: Date | null;
  let heartbeatAt: Date | null;
  if (request.stampClaim === true) {
    claimedAt = request.at;
    heartbeatAt = request.at;
  } else if (
    toStatus !== 'in_progress' ||
    toAssigneeKind !== 'agent' ||
    statusChanged ||
    assigneeChanged
  ) {
    // Exit from in_progress, exit from agent assignment, any assignment
    // change, or a non-claim entrance into in_progress: no lease survives.
    claimedAt = null;
    heartbeatAt = null;
  } else {
    claimedAt = before.claimedAt;
    heartbeatAt = before.heartbeatAt;
  }

  const stampsChanged =
    !sameStamp(claimedAt, before.claimedAt) || !sameStamp(heartbeatAt, before.heartbeatAt);
  if (!statusChanged && !assigneeChanged && !stampsChanged) {
    return noop({});
  }

  // Retiring the block closes the open question as withdrawn — never as
  // answered. System transitions (merge, rollup) always withdraw on a
  // status change; a manual move withdraws only into a terminal status,
  // so moving blocked → todo cannot bypass the answer the claim gate
  // requires. The question-block cause never withdraws its own question.
  let withdrawnQuestionId: number | null = null;
  if (openQuestion !== undefined && statusChanged) {
    const withdraws =
      request.cause === 'pr_merge' ||
      request.cause === 'sub_issue_rollup' ||
      ((request.cause === 'manual' || request.cause === 'work_order') &&
        (TERMINAL_STATUSES as readonly string[]).includes(toStatus));
    if (withdraws) {
      const [withdrawn] = await executor
        .update(issueQuestions)
        .set({ status: 'withdrawn' })
        .where(
          and(
            eq(issueQuestions.id, openQuestion.id),
            eq(issueQuestions.status, 'open'),
          ),
        )
        .returning({ id: issueQuestions.id });
      withdrawnQuestionId = withdrawn?.id ?? null;
    }
  }

  const [after] = await executor
    .update(issues)
    .set({ status: toStatus, assigneeKind: toAssigneeKind, claimedAt, heartbeatAt })
    .where(eq(issues.id, before.id))
    .returning();
  if (!after) throw new ApiError(404, `Issue ${before.id} not found`);

  // Record the transition like every other status change. A stale-claim
  // reclaim keeps its in_progress → in_progress history row; a patch that
  // leaves the status alone records nothing (legacy behavior).
  if (statusChanged || request.stampClaim === true) {
    await executor.insert(activities).values({
      issueId: before.id,
      kind: 'status_changed',
      actorKind: request.actor.kind,
      payload: {
        from: before.status,
        to: toStatus,
        ...(request.statusPayloadExtra ?? {}),
        ...agentTokenAttribution(request.actor.token),
      },
    });
  }

  return {
    before,
    after,
    changed: true,
    statusChanged,
    assigneeChanged,
    withdrawnQuestionId,
    skippedOpenQuestion: false,
  };
}

/** Re-read one issue row under lock (shared by transition callers). */
export async function lockIssueRow(
  executor: TransitionExecutor,
  issueId: number,
): Promise<IssueRow> {
  const [row] = await executor
    .select()
    .from(issues)
    .where(eq(issues.id, issueId))
    .for('update')
    .limit(1);
  if (!row) throw new ApiError(404, `Issue ${issueId} not found`);
  return row;
}
