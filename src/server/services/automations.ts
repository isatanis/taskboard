import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  automations,
  comments,
  issues,
  prMergeRuleReceipts,
  projects,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import {
  createAutomationRequestSchema,
  updateAutomationRequestSchema,
  type AutomationAction,
  type AutomationConditions,
  type AutomationResponse,
  type AutomationTrigger,
  type IssueStatus,
} from '../../shared/contracts.js';

export type { AutomationAction, AutomationConditions, AutomationTrigger };

export interface CreateAutomationInput {
  name: string;
  enabled?: boolean;
  trigger: AutomationTrigger;
  conditions?: AutomationConditions;
  actions: AutomationAction[];
}

export interface UpdateAutomationPatch {
  name?: string;
  enabled?: boolean;
  trigger?: AutomationTrigger;
  conditions?: AutomationConditions;
  actions?: AutomationAction[];
}

export type Automation = typeof automations.$inferSelect;

export type AutomationEvent =
  | { type: 'issue_created'; issueId: number }
  | { type: 'status_changed'; issueId: number; from: IssueStatus; to: IssueStatus }
  | { type: 'pr_merged'; issueId: number; pullRequestId: number }
  | { type: 'agent_comment'; issueId: number; commentId: number }
  | { type: 'agent_claimed'; issueId: number }
  // Typed managed-run facts (7D), fired post-commit by their owning
  // services with the immutable source id (run/delivery/question) as
  // the idempotency scope. They never redefine the historic triggers
  // above, and `work_submitted` is an automation trigger only — the
  // inbox keeps deriving its single completion item from
  // `agent_completed`, never from this event.
  | { type: 'run_started'; issueId: number; runId: number }
  | { type: 'work_submitted'; issueId: number; deliveryId: number }
  | { type: 'question_opened'; issueId: number; questionId: number };

/**
 * Shared state for one originating operation. `appliedAutomationIds` is
 * the loop guard: a rule that has already applied during this operation
 * never applies again, so a rule whose action would re-trigger itself
 * (directly or through a ping-pong with another rule) terminates.
 * `actionCount` caps total actions across the whole cascade.
 */
export interface AutomationRunContext {
  appliedAutomationIds: Set<number>;
  actionCount: number;
}

export function createAutomationRunContext(): AutomationRunContext {
  return { appliedAutomationIds: new Set(), actionCount: 0 };
}

// Hard cap on actions executed for one originating event (including the
// cascade its actions trigger). Keeps a pathological rule set bounded.
export const MAX_AUTOMATION_ACTIONS_PER_EVENT = 20;

export interface AutomationsServiceDeps {
  // Reserved for parity with the other service factories; the engine
  // needs no external clients today.
  logger?: Pick<Console, 'error'>;
  now?: () => Date;
  /**
   * Test seam (Fix A regression): invoked after the unlocked legacy
   * mode peek classifies a project as legacy and before the legacy
   * rule transaction takes the project lock, so a test can flip the
   * execution mode on a second connection and force the interleaving
   * the in-transaction recheck must survive. Never set in production
   * wiring.
   */
  afterLegacyModePeek?: (info: {
    automationId: number;
    issueId: number;
    projectId: number;
  }) => void | Promise<void>;
}

export interface AutomationsService {
  createAutomation(input: CreateAutomationInput): Promise<Automation>;
  listAutomations(): Promise<Automation[]>;
  updateAutomation(id: number, patch: UpdateAutomationPatch): Promise<Automation>;
  deleteAutomation(id: number): Promise<void>;
  /**
   * Evaluate enabled rules for one event in creation order. Each rule's
   * conditions are checked against the issue as left by earlier rules
   * (later rules win on a shared field). Failures from a single rule are
   * logged and skipped so one bad rule cannot block the remaining rules
   * or the originating operation.
   */
  runForEvent(event: AutomationEvent, ctx?: AutomationRunContext): Promise<void>;
}

type IssueRow = typeof issues.$inferSelect;

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

/**
 * Immutable source identity for the 7D typed events, or null for the
 * historic events (whose existing dedup/guard semantics are kept).
 * Idempotency is scoped to (source event kind, source id, rule): the
 * `automation_applied` marker records all three, so a replayed or
 * restarted post-commit hook for the same source fact never refires.
 */
function sourceOf(event: AutomationEvent): { kind: string; id: number } | null {
  if (event.type === 'run_started') return { kind: 'run_started', id: event.runId };
  if (event.type === 'work_submitted') return { kind: 'work_submitted', id: event.deliveryId };
  if (event.type === 'question_opened') return { kind: 'question_opened', id: event.questionId };
  return null;
}

async function alreadyAppliedForSource(
  executor: Pick<Db, 'select'>,
  rule: Automation,
  event: AutomationEvent,
): Promise<boolean> {
  const source = sourceOf(event);
  if (!source) return false;
  const [row] = await executor
    .select({ id: activities.id })
    .from(activities)
    .where(
      and(
        eq(activities.issueId, event.issueId),
        eq(activities.kind, 'automation_applied'),
        sql`${activities.payload}->>'automationId' = ${String(rule.id)}`,
        sql`${activities.payload}->>'sourceEvent' = ${source.kind}`,
        sql`${activities.payload}->>'sourceId' = ${String(source.id)}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

function triggerMatches(rule: Automation, event: AutomationEvent): boolean {
  const trigger = rule.trigger;
  if (trigger.type !== event.type) return false;
  if (trigger.type === 'status_changed' && event.type === 'status_changed') {
    return trigger.status === event.to;
  }
  return true;
}

function conditionsMatch(conditions: AutomationConditions, issue: IssueRow): boolean {
  if (conditions.projectId != null && issue.projectId !== conditions.projectId) return false;
  if (
    conditions.labelIncludes != null &&
    !issue.labels.includes(conditions.labelIncludes)
  ) {
    return false;
  }
  if (conditions.priority != null && issue.priority !== conditions.priority) return false;
  if (
    conditions.assigneeKind != null &&
    issue.assigneeKind !== conditions.assigneeKind
  ) {
    return false;
  }
  return true;
}

export function toAutomationResponse(row: Automation): AutomationResponse {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    trigger: row.trigger,
    conditions: row.conditions ?? {},
    actions: row.actions,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createAutomationsService(
  db: Db,
  deps?: AutomationsServiceDeps,
): AutomationsService {
  const logError = deps?.logger?.error.bind(deps.logger) ?? console.error;
  const now = deps?.now ?? (() => new Date());

  /**
   * Legacy rule application (Fix A): one transaction under the PROJECT
   * lock — never just the issue lock — that re-reads `executionMode`
   * after locking. The caller classified the project from an unlocked
   * peek, and the guarded mode switch takes this same project lock, so
   * either this transaction commits fully legacy before a switch can
   * start, or the switch committed first and the re-read below sees
   * managed-family and delegates to the managed paths (status/
   * assignment actions skipped and recorded there, exactly as a
   * from-the-start managed rule behaves). Without the re-read, a flip
   * between peek and transition let a legacy rule complete managed
   * work with no approved order, delivery, or acceptance. Conditions
   * and the redelivery/source guards are likewise rechecked against
   * the locked row, and the `automation_applied` marker commits in
   * the same transaction as the effects (the managed-path shape);
   * secondary events are returned for post-commit firing by the
   * caller, as before.
   */
  async function applyLegacyRule(
    rule: Automation,
    event: AutomationEvent,
    ctx: AutomationRunContext,
  ): Promise<{ flippedToManaged: boolean; secondary: AutomationEvent[] }> {
    return db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, event.issueId))
        .limit(1);
      if (!peek) return { flippedToManaged: false, secondary: [] };
      await lockProjectRow(tx, peek.projectId);
      const [modeRow] = await tx
        .select({ executionMode: projects.executionMode })
        .from(projects)
        .where(eq(projects.id, peek.projectId))
        .limit(1);
      if (modeRow !== undefined && modeRow.executionMode !== 'legacy') {
        // Flipped since the peek: write nothing here. The caller
        // delegates to the managed paths, and managed-family is a
        // one-way door (the switch refuses a return to legacy), so
        // the delegation cannot race a flip back.
        return { flippedToManaged: true, secondary: [] };
      }
      const locked = await lockIssueRow(tx, event.issueId);
      if (!conditionsMatch(rule.conditions ?? {}, locked)) {
        return { flippedToManaged: false, secondary: [] };
      }
      if (await alreadyAppliedForPr(tx, rule, event)) {
        return { flippedToManaged: false, secondary: [] };
      }
      if (await alreadyAppliedForSource(tx, rule, event)) {
        return { flippedToManaged: false, secondary: [] };
      }

      const secondary: AutomationEvent[] = [];
      let current: IssueRow = locked;
      for (const action of rule.actions) {
        if (ctx.actionCount >= MAX_AUTOMATION_ACTIONS_PER_EVENT) break;
        ctx.actionCount += 1;
        switch (action.type) {
          case 'set_status': {
            if (current.status !== action.status) {
              const from = current.status;
              const result = await transitionIssue(tx, current, {
                actor: { kind: null },
                cause: 'automation',
                toStatus: action.status,
                at: now(),
              });
              current = result.after;
              if (result.statusChanged) {
                secondary.push({
                  type: 'status_changed',
                  issueId: current.id,
                  from,
                  to: action.status,
                });
              }
            }
            break;
          }
          case 'set_priority': {
            if (current.priority !== action.priority) {
              await tx
                .update(issues)
                .set({ priority: action.priority })
                .where(eq(issues.id, current.id));
              current = { ...current, priority: action.priority };
            }
            break;
          }
          case 'add_label': {
            // Union only: automation labels never replace existing ones.
            if (!current.labels.includes(action.label)) {
              const labels = [...current.labels, action.label];
              await tx.update(issues).set({ labels }).where(eq(issues.id, current.id));
              current = { ...current, labels };
            }
            break;
          }
          case 'set_assignee_kind': {
            if (current.assigneeKind !== action.assigneeKind) {
              const result = await transitionIssue(tx, current, {
                actor: { kind: null },
                cause: 'automation',
                toAssigneeKind: action.assigneeKind,
                at: now(),
              });
              current = result.after;
              if (action.assigneeKind === 'agent' && result.assigneeChanged) {
                secondary.push({ type: 'agent_claimed', issueId: current.id });
              }
            }
            break;
          }
          case 'post_comment': {
            // Fixed template text, attributed to `system` so automation
            // comments stay distinct from user/agent/github ones. The
            // direct insert (not the issues service) also means a
            // system comment never fires the `agent_comment` trigger.
            await tx.insert(comments).values({
              issueId: current.id,
              authorKind: 'system',
              bodyMd: action.bodyMd,
            });
            break;
          }
        }
      }

      const payload: Record<string, unknown> = {
        automationId: rule.id,
        ruleId: rule.id,
        name: rule.name,
        trigger: event.type,
        actionTypes: rule.actions.map((a) => a.type),
      };
      if (event.type === 'pr_merged') payload.pullRequestId = event.pullRequestId;
      const source = sourceOf(event);
      if (source) {
        payload.sourceEvent = source.kind;
        payload.sourceId = source.id;
      }
      await tx.insert(activities).values({
        issueId: event.issueId,
        kind: 'automation_applied',
        payload,
      });
      return { flippedToManaged: false, secondary };
    });
  }

  async function assertProjectExists(projectId: number | null | undefined): Promise<void> {
    if (projectId == null) return;
    const [row] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!row) throw new ApiError(422, `Unknown project id(s): ${projectId}`);
  }

  async function createAutomation(input: CreateAutomationInput): Promise<Automation> {
    const parsed = createAutomationRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    await assertProjectExists(data.conditions?.projectId);
    const [row] = await db
      .insert(automations)
      .values({
        name: data.name,
        enabled: data.enabled ?? true,
        trigger: data.trigger,
        conditions: data.conditions ?? {},
        actions: data.actions,
      })
      .returning();
    return row;
  }

  async function listAutomations(): Promise<Automation[]> {
    return db.select().from(automations).orderBy(asc(automations.id));
  }

  async function updateAutomation(
    id: number,
    patch: UpdateAutomationPatch,
  ): Promise<Automation> {
    const parsed = updateAutomationRequestSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    await assertProjectExists(data.conditions?.projectId);
    const updates: Partial<Automation> = {};
    if (data.name !== undefined) updates.name = data.name;
    if (data.enabled !== undefined) updates.enabled = data.enabled;
    if (data.trigger !== undefined) updates.trigger = data.trigger;
    if (data.conditions !== undefined) updates.conditions = data.conditions;
    if (data.actions !== undefined) updates.actions = data.actions;
    const [row] =
      Object.keys(updates).length > 0
        ? await db.update(automations).set(updates).where(eq(automations.id, id)).returning()
        : await db.select().from(automations).where(eq(automations.id, id)).limit(1);
    if (!row) throw new ApiError(404, `Automation ${id} not found`);
    return row;
  }

  async function deleteAutomation(id: number): Promise<void> {
    const [row] = await db
      .delete(automations)
      .where(eq(automations.id, id))
      .returning({ id: automations.id });
    if (!row) throw new ApiError(404, `Automation ${id} not found`);
  }

  /**
   * Managed `pr_merged` rule application (4B): the unique
   * (issue, PR, rule) receipt, the rule's effects, and the
   * `automation_applied` marker commit in one transaction, so a
   * redelivered merge can never refire or half-apply the rule. Only
   * the managed-safe actions run here (labels, priority, system
   * notes); status/assignment actions are skipped and recorded,
   * exactly as the generic path records them for managed projects.
   * A receipt conflict means the rule already applied — skip without
   * effects. No secondary events arise: the skipped actions were the
   * only ones that could re-trigger the engine on managed work.
   */
  async function applyManagedPrMergedRule(
    rule: Automation,
    event: { issueId: number; pullRequestId: number },
    ctx: AutomationRunContext,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      // Project lock first (review fix): the same lock every managed
      // `get_work_context` snapshot takes, so the receipt, effects,
      // bump, and marker below commit atomically against readers.
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, event.issueId))
        .limit(1);
      if (!peek) return;
      await lockProjectRow(tx, peek.projectId);
      const locked = await lockIssueRow(tx, event.issueId);
      if (!conditionsMatch(rule.conditions ?? {}, locked)) return;
      const [receipt] = await tx
        .insert(prMergeRuleReceipts)
        .values({
          issueId: locked.id,
          pullRequestId: event.pullRequestId,
          automationId: rule.id,
        })
        .onConflictDoNothing()
        .returning();
      if (!receipt) return;

      const skippedActionTypes: string[] = [];
      let appliedAny = false;
      let current: IssueRow = locked;
      for (const action of rule.actions) {
        if (ctx.actionCount >= MAX_AUTOMATION_ACTIONS_PER_EVENT) break;
        ctx.actionCount += 1;
        switch (action.type) {
          case 'set_status':
          case 'set_assignee_kind': {
            // Never let a generic rule bypass managed gates (4B).
            skippedActionTypes.push(action.type);
            break;
          }
          case 'set_priority': {
            if (current.priority !== action.priority) {
              await tx
                .update(issues)
                .set({ priority: action.priority })
                .where(eq(issues.id, current.id));
              current = { ...current, priority: action.priority };
              appliedAny = true;
            }
            break;
          }
          case 'add_label': {
            if (!current.labels.includes(action.label)) {
              const labels = [...current.labels, action.label];
              await tx.update(issues).set({ labels }).where(eq(issues.id, current.id));
              current = { ...current, labels };
              appliedAny = true;
            }
            break;
          }
          case 'post_comment': {
            await tx.insert(comments).values({
              issueId: current.id,
              authorKind: 'system',
              bodyMd: action.bodyMd,
            });
            appliedAny = true;
            break;
          }
        }
      }
      // Managed automation effects are context-visible (5B): one bump
      // in the receipt transaction when anything actually applied.
      if (appliedAny) {
        await bumpContext(tx, locked.id);
      }

      const payload: Record<string, unknown> = {
        automationId: rule.id,
        ruleId: rule.id,
        name: rule.name,
        trigger: 'pr_merged',
        actionTypes: rule.actions.map((a) => a.type),
        pullRequestId: event.pullRequestId,
      };
      if (skippedActionTypes.length > 0) payload.skippedActionTypes = skippedActionTypes;
      await tx.insert(activities).values({
        issueId: locked.id,
        kind: 'automation_applied',
        payload,
      });
    });
  }

  /**
   * Managed generic rule application (review fix): the issue-mutating
   * actions (labels, priority, system notes), the context bump, and
   * the `automation_applied` marker commit in ONE transaction under
   * the project lock — mirroring the managed `pr_merged` path above —
   * so a concurrent `get_work_context` can never observe the effects
   * without the version advance (or vice versa). Conditions are
   * rechecked against the locked row (the issue as earlier rules in
   * this cascade left it). Status/assignment actions are skipped and
   * recorded, as everywhere on managed work; no secondary events arise
   * from the managed-safe actions, so none are fired. There is no
   * receipt here: only `pr_merged` rules are redelivery-scoped, and
   * the per-operation context guard in `runForEvent` bounds re-entry.
   */
  async function applyManagedRule(
    rule: Automation,
    event: AutomationEvent,
    ctx: AutomationRunContext,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, event.issueId))
        .limit(1);
      if (!peek) return;
      await lockProjectRow(tx, peek.projectId);
      const locked = await lockIssueRow(tx, event.issueId);
      if (!conditionsMatch(rule.conditions ?? {}, locked)) return;
      // 7D source idempotency, rechecked under the issue lock inside
      // the effects transaction: a replayed/restarted hook for the
      // same immutable source fact (run/delivery/question) + rule
      // finds the recorded marker and applies nothing.
      if (await alreadyAppliedForSource(tx, rule, event)) return;

      const skippedActionTypes: string[] = [];
      let appliedAny = false;
      let current: IssueRow = locked;
      for (const action of rule.actions) {
        if (ctx.actionCount >= MAX_AUTOMATION_ACTIONS_PER_EVENT) break;
        ctx.actionCount += 1;
        switch (action.type) {
          case 'set_status':
          case 'set_assignee_kind': {
            skippedActionTypes.push(action.type);
            break;
          }
          case 'set_priority': {
            if (current.priority !== action.priority) {
              await tx
                .update(issues)
                .set({ priority: action.priority })
                .where(eq(issues.id, current.id));
              current = { ...current, priority: action.priority };
              appliedAny = true;
            }
            break;
          }
          case 'add_label': {
            if (!current.labels.includes(action.label)) {
              const labels = [...current.labels, action.label];
              await tx.update(issues).set({ labels }).where(eq(issues.id, current.id));
              current = { ...current, labels };
              appliedAny = true;
            }
            break;
          }
          case 'post_comment': {
            await tx.insert(comments).values({
              issueId: current.id,
              authorKind: 'system',
              bodyMd: action.bodyMd,
            });
            appliedAny = true;
            break;
          }
        }
      }
      if (appliedAny) {
        await bumpContext(tx, locked.id);
      }

      const payload: Record<string, unknown> = {
        automationId: rule.id,
        ruleId: rule.id,
        name: rule.name,
        trigger: event.type,
        actionTypes: rule.actions.map((a) => a.type),
      };
      if (event.type === 'pr_merged') payload.pullRequestId = event.pullRequestId;
      const source = sourceOf(event);
      if (source) {
        payload.sourceEvent = source.kind;
        payload.sourceId = source.id;
      }
      if (skippedActionTypes.length > 0) payload.skippedActionTypes = skippedActionTypes;
      await tx.insert(activities).values({
        issueId: locked.id,
        kind: 'automation_applied',
        payload,
      });
    });
  }

  async function loadIssue(issueId: number): Promise<IssueRow | undefined> {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    return row;
  }

  // PR-merged automations must be idempotent per (issue, rule, PR), like
  // `applyPullRequestMerged` is per (issue, PR): a redelivered webhook
  // re-runs this check and finds the recorded application.
  async function alreadyAppliedForPr(
    executor: Pick<Db, 'select'>,
    rule: Automation,
    event: AutomationEvent,
  ): Promise<boolean> {
    if (event.type !== 'pr_merged') return false;
    const [row] = await executor
      .select({ id: activities.id })
      .from(activities)
      .where(
        and(
          eq(activities.issueId, event.issueId),
          eq(activities.kind, 'automation_applied'),
          sql`${activities.payload}->>'automationId' = ${String(rule.id)}`,
          sql`${activities.payload}->>'pullRequestId' = ${String(event.pullRequestId)}`,
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  async function runForEvent(
    event: AutomationEvent,
    providedCtx?: AutomationRunContext,
  ): Promise<void> {
    const ctx = providedCtx ?? createAutomationRunContext();
    const rules = await db
      .select()
      .from(automations)
      .where(eq(automations.enabled, true))
      .orderBy(asc(automations.id));

    for (const rule of rules) {
      if (ctx.actionCount >= MAX_AUTOMATION_ACTIONS_PER_EVENT) return;
      if (!triggerMatches(rule, event)) continue;
      // Originating-rule guard: never apply the same rule twice during
      // one originating operation, even if an action re-triggers it.
      if (ctx.appliedAutomationIds.has(rule.id)) continue;
      try {
        if (await alreadyAppliedForPr(db, rule, event)) continue;
        if (await alreadyAppliedForSource(db, rule, event)) continue;
        const issue = await loadIssue(event.issueId);
        if (!issue) continue;
        if (!conditionsMatch(rule.conditions ?? {}, issue)) continue;

        ctx.appliedAutomationIds.add(rule.id);
        // Managed projects (2B): rules may only add labels, set priority,
        // and post system notes. Status/assignment actions are skipped —
        // never silently: the managed paths record them in
        // `skippedActionTypes` on the automation_applied activity.
        // This peek is unlocked and only dispatches; the legacy path
        // re-reads the mode under the project lock before mutating
        // (Fix A), because a switch can commit between this read and
        // the legacy transaction.
        const [modeRow] = await db
          .select({ executionMode: projects.executionMode })
          .from(projects)
          .where(eq(projects.id, issue.projectId))
          .limit(1);
        const managed = modeRow !== undefined && modeRow.executionMode !== 'legacy';

        // Managed PR-merge rules apply through the receipted
        // transactional path (4B); other managed events apply through
        // the single-transaction managed path (review fix); legacy
        // projects apply through the project-locked legacy path.
        if (managed && event.type === 'pr_merged') {
          await applyManagedPrMergedRule(rule, event, ctx);
          continue;
        }
        if (managed) {
          await applyManagedRule(rule, event, ctx);
          continue;
        }

        await deps?.afterLegacyModePeek?.({
          automationId: rule.id,
          issueId: event.issueId,
          projectId: issue.projectId,
        });
        const outcome = await applyLegacyRule(rule, event, ctx);
        if (outcome.flippedToManaged) {
          // The mode flipped between the peeks above and the legacy
          // transaction's project lock: degrade to the managed paths
          // (receipted for pr_merged, generic otherwise) instead of
          // applying any legacy transition.
          if (event.type === 'pr_merged') {
            await applyManagedPrMergedRule(rule, event, ctx);
          } else {
            await applyManagedRule(rule, event, ctx);
          }
          continue;
        }

        for (const next of outcome.secondary) {
          await runForEvent(next, ctx);
        }
      } catch (err) {
        // One failing rule must not block later rules or undo the
        // originating operation; the failure is logged, not surfaced.
        logError(`Automation ${rule.id} (${rule.name}) failed`, err);
      }
    }
  }

  return { createAutomation, listAutomations, updateAutomation, deleteAutomation, runForEvent };
}
