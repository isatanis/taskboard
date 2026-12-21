import { and, eq, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { activities, issues, issueLinks, issueQuestions, projects } from '../db/schema.js';
import { agentTokenAttribution, type AgentTokenActor } from '../lib/attribution.js';
import { ApiError } from '../lib/errors.js';
import type { AssigneeKind, AuthorKind, IssueStatus } from '../../shared/contracts.js';

export type IssueRow = typeof issues.$inferSelect;

/** Minimal executor surface shared by the Db and a transaction handle. */
export type TransitionExecutor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export function normalizeKey(key: string): string {
  return key.trim().toUpperCase();
}

export async function findIssueByKey(
  executor: TransitionExecutor,
  rawKey: string,
): Promise<IssueRow> {
  const key = normalizeKey(rawKey);
  const [row] = key
    ? await executor.select().from(issues).where(eq(issues.key, key)).limit(1)
    : [];
  if (!row) throw new ApiError(404, `Issue ${normalizeKey(rawKey) || rawKey} not found`);
  return row;
}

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

/**
 * The one context-version bumper (5B, review fix: housed here so the
 * transition writer below can bump adjacent family rows without an
 * import cycle; re-exported from `workContext.ts`). Every
 * context-visible writer — REST edits and comments, merge sync,
 * automations, questions, progress, family moves, dependency links —
 * advances the issue's `contextVersion` through here, inside its own
 * transaction (callers already hold the project lock first, so a
 * `get_work_context` snapshot taken under the same lock can never
 * observe bumped-or-not halves). The increment is atomic
 * (`contextVersion + 1` in SQL) rather than a read-modify-write of a
 * possibly stale row copy. Legacy-family issues never move: their
 * version counters are inert by design (2B), so the mode guard lives
 * here once instead of at every call site. Heartbeat never calls this.
 */
export async function bumpContext(
  executor: TransitionExecutor,
  issueId: number,
): Promise<number> {
  const [row] = await executor
    .select({
      contextVersion: issues.contextVersion,
      executionMode: projects.executionMode,
    })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(eq(issues.id, issueId))
    .limit(1);
  if (!row) throw new ApiError(404, `Issue ${issueId} not found`);
  if (row.executionMode === 'legacy') return row.contextVersion;
  const [updated] = await executor
    .update(issues)
    .set({ contextVersion: sql`${issues.contextVersion} + 1` })
    .where(eq(issues.id, issueId))
    .returning({ contextVersion: issues.contextVersion });
  return updated?.contextVersion ?? row.contextVersion + 1;
}


/**
 * Advance one project's monotonic queue revision (7D wake hints).
 * Called inside readiness-changing mutations so an idle
 * `wait_for_work` waiter re-checks authoritatively. The revision is
 * a hint only — it never grants eligibility — and legacy projects
 * never move (their wait maps are empty by construction, so legacy
 * rows must not take a project-row write here). The increment is
 * atomic (`queue_revision + 1` in SQL); callers that already hold
 * the project lock simply update the row they hold.
 */
export async function bumpQueueRevision(
  executor: TransitionExecutor,
  projectId: number,
): Promise<void> {
  const [row] = await executor
    .select({ executionMode: projects.executionMode })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row || row.executionMode === 'legacy') return;
  await executor
    .update(projects)
    .set({ queueRevision: sql`${projects.queueRevision} + 1` })
    .where(eq(projects.id, projectId));
}

/**
 * Direct link-neighbor ids of an issue (gate I-2): endpoints of every
 * `issue_links` row naming it, in either direction and of every kind
 * (`blocks`, `related_to` incl. follow-up links, `duplicate_of`),
 * sorted ascending and excluding the issue itself. Links are
 * same-project by construction, so callers already holding the
 * project lock bump these atomically with it.
 */
export async function loadDirectLinkNeighborIds(
  executor: TransitionExecutor,
  issueId: number,
): Promise<number[]> {
  const rows = await executor
    .select({ sourceId: issueLinks.sourceId, targetId: issueLinks.targetId })
    .from(issueLinks)
    .where(or(eq(issueLinks.sourceId, issueId), eq(issueLinks.targetId, issueId)));
  const ids = new Set<number>();
  for (const row of rows) {
    ids.add(row.sourceId);
    ids.add(row.targetId);
  }
  ids.delete(issueId);
  return [...ids].sort((a, b) => a - b);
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

  // Family adjacency (review fix): a child's status is a rendered fact
  // in its parent's sub-issue list and its siblings' sibling lists, so
  // a status change on a sub-issue advances the parent's and siblings'
  // context versions in this same transaction (ascending ids; the
  // helper is legacy-inert, and managed status writers all hold the
  // project lock first, so the equal-version snapshot stays sound).
  // The transitioning issue itself is NOT bumped here — callers that
  // own the operation bump it exactly once via `bumpContext`.
  // Downward adjacency (5C-b): direct children render this issue's
  // status in their `Parent issue:` line, so a parent's status change
  // advances every child here too — status-driven downward bumps are
  // owned by this helper, which is why the title-driven set in
  // `updateIssue` stays empty on combined title+status patches.
  if (statusChanged) {
    const familyIds = new Set<number>();
    if (before.parentId !== null) {
      familyIds.add(before.parentId);
      const siblingRows = await executor
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.parentId, before.parentId),
            sql`${issues.id} <> ${before.id}`,
          ),
        );
      for (const sibling of siblingRows) familyIds.add(sibling.id);
    }
    const childRows = await executor
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.parentId, before.id));
    for (const child of childRows) familyIds.add(child.id);
    // Link-neighbor adjacency (gate I-2): direct endpoints of every
    // link kind render this issue's status in their dependency
    // facts, so they advance in the same deduped set — a neighbor
    // that is also parent/sibling/child still bumps exactly once.
    for (const neighborId of await loadDirectLinkNeighborIds(executor, before.id)) {
      familyIds.add(neighborId);
    }
    familyIds.delete(before.id);
    for (const familyId of [...familyIds].sort((a, b) => a - b)) {
      await bumpContext(executor, familyId);
    }
  }

  // Wake-hint revision (7D): a status/assignee change is the central
  // readiness-changing mutation (approval, acquisition, submission,
  // answer, acceptance, manual moves, terminal outcomes all pass
  // through here), so the project's queue revision advances in the
  // same transaction. No-op transitions returned earlier and never
  // reach this; readiness changes that do not move the issue
  // (approval onto an already-todo issue, human retry of due work,
  // mode switches, scheduling links) bump explicitly at their sites.
  if (statusChanged || assigneeChanged) {
    await bumpQueueRevision(executor, before.projectId);
  }

  if (statusChanged && toStatus === 'done') {
    const { autoQueueDependentsTx } = await import('./autoQueue.js');
    await autoQueueDependentsTx(executor, before.id);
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
