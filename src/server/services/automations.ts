import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  automations,
  comments,
  issues,
  projects,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { lockIssueRow, transitionIssue } from './issueTransitions.js';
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
  | { type: 'agent_claimed'; issueId: number };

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

  // Status/assignment actions go through the shared transition helper in
  // their own transaction (the engine has no ambient transaction): the
  // helper locks the issue, clears lease stamps on exit/reassignment,
  // records the legacy `{from,to}` activity with no actor, and refuses
  // to move past an open question. Post-commit rule firing stays here.
  async function applyTransition(
    issueId: number,
    patch: { toStatus?: IssueStatus; toAssigneeKind?: 'unassigned' | 'user' | 'agent' },
  ) {
    return db.transaction(async (tx) => {
      const locked = await lockIssueRow(tx, issueId);
      return transitionIssue(tx, locked, {
        actor: { kind: null },
        cause: 'automation',
        toStatus: patch.toStatus,
        toAssigneeKind: patch.toAssigneeKind,
        at: now(),
      });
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

  async function loadIssue(issueId: number): Promise<IssueRow | undefined> {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    return row;
  }

  // PR-merged automations must be idempotent per (issue, rule, PR), like
  // `applyPullRequestMerged` is per (issue, PR): a redelivered webhook
  // re-runs this check and finds the recorded application.
  async function alreadyAppliedForPr(
    rule: Automation,
    event: AutomationEvent,
  ): Promise<boolean> {
    if (event.type !== 'pr_merged') return false;
    const [row] = await db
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
        if (await alreadyAppliedForPr(rule, event)) continue;
        const issue = await loadIssue(event.issueId);
        if (!issue) continue;
        if (!conditionsMatch(rule.conditions ?? {}, issue)) continue;

        ctx.appliedAutomationIds.add(rule.id);
        const secondary: AutomationEvent[] = [];
        const skippedActionTypes: string[] = [];
        let current: IssueRow = issue;
        // Managed projects (2B): rules may only add labels, set priority,
        // and post system notes. Status/assignment actions are skipped —
        // never silently: they are recorded in `skippedActionTypes` on
        // the automation_applied activity below.
        const [modeRow] = await db
          .select({ executionMode: projects.executionMode })
          .from(projects)
          .where(eq(projects.id, issue.projectId))
          .limit(1);
        const managed = modeRow !== undefined && modeRow.executionMode !== 'legacy';

        for (const action of rule.actions) {
          if (ctx.actionCount >= MAX_AUTOMATION_ACTIONS_PER_EVENT) break;
          ctx.actionCount += 1;
          switch (action.type) {
            case 'set_status': {
              if (managed) {
                skippedActionTypes.push(action.type);
                break;
              }
              if (current.status !== action.status) {
                const from = current.status;
                const result = await applyTransition(current.id, { toStatus: action.status });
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
                await db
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
                await db
                  .update(issues)
                  .set({ labels })
                  .where(eq(issues.id, current.id));
                current = { ...current, labels };
              }
              break;
            }
            case 'set_assignee_kind': {
              if (managed) {
                skippedActionTypes.push(action.type);
                break;
              }
              if (current.assigneeKind !== action.assigneeKind) {
                const result = await applyTransition(current.id, {
                  toAssigneeKind: action.assigneeKind,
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
              await db.insert(comments).values({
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
        if (skippedActionTypes.length > 0) payload.skippedActionTypes = skippedActionTypes;
        await db.insert(activities).values({
          issueId: event.issueId,
          kind: 'automation_applied',
          payload,
        });

        for (const next of secondary) {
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
