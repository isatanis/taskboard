import { and, asc, eq, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client.js';
import { agentRuns, issues, issueLinks, projects, workOrders } from '../db/schema.js';
import { ApiError, firstIssueMessage } from '../lib/errors.js';
import {
  createIssueLinkRequestSchema,
  deleteIssueLinkRequestSchema,
  ownerKeySchema,
  type AuthorKind,
  type IssueLinkKind,
  type IssueLinkRelation,
} from '../../shared/contracts.js';
import { bumpQueueRevision, lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import { insertWorkEvent } from './workEvents.js';
import { withReceipt } from './workReceipts.js';
import { isUniqueViolation } from '../db/client.js';

export type IssueLinkRow = typeof issueLinks.$inferSelect;
type IssueRow = typeof issues.$inferSelect;

export interface IssueLinkView {
  id: number;
  kind: IssueLinkKind;
  sourceId: number;
  targetId: number;
  sourceKey: string;
  targetKey: string;
  sourceTitle: string;
  targetTitle: string;
  sourceStatus: IssueRow['status'];
  targetStatus: IssueRow['status'];
  createdAt: Date;
}

export interface CreateIssueLinkInput {
  otherIssueId: number;
  relation: IssueLinkRelation;
}

export interface DeleteIssueLinkInput {
  confirmUnresolved?: boolean;
}

export interface DeleteIssueLinkResult {
  linkId: number;
  deleted: true;
}

export interface IssueLinksService {
  listLinks(issueId: number, ownerKey: string): Promise<IssueLinkView[]>;
  createLink(
    anchorIssueId: number,
    ownerKey: string,
    requestId: string,
    input: CreateIssueLinkInput,
  ): Promise<IssueLinkView>;
  deleteLink(
    anchorIssueId: number,
    linkId: number,
    ownerKey: string,
    requestId: string,
    input: DeleteIssueLinkInput,
  ): Promise<DeleteIssueLinkResult>;
}

export interface IssueLinksServiceDeps {
  now?: () => Date;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

const ENDED_ORDER_STATES = ['accepted', 'superseded', 'cancelled'] as const;

function assertHumanOwner(ownerKey: string): void {
  const parsed = ownerKeySchema.safeParse(ownerKey);
  if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
  if (!parsed.data.startsWith('user:')) {
    throw new ApiError(403, 'Issue dependency links are owner-only human operations');
  }
}

/** Normalize a presentation relation (from the anchor issue) to the canonical stored row. */
function canonicalLink(
  anchorIssueId: number,
  otherIssueId: number,
  relation: IssueLinkRelation,
): { sourceId: number; targetId: number; kind: IssueLinkKind } {
  switch (relation) {
    case 'blocks':
      return { sourceId: anchorIssueId, targetId: otherIssueId, kind: 'blocks' };
    case 'blocked_by':
      return { sourceId: otherIssueId, targetId: anchorIssueId, kind: 'blocks' };
    case 'related_to':
      return anchorIssueId < otherIssueId
        ? { sourceId: anchorIssueId, targetId: otherIssueId, kind: 'related_to' }
        : { sourceId: otherIssueId, targetId: anchorIssueId, kind: 'related_to' };
    case 'duplicate_of':
      return { sourceId: anchorIssueId, targetId: otherIssueId, kind: 'duplicate_of' };
    case 'has_duplicate':
      return { sourceId: otherIssueId, targetId: anchorIssueId, kind: 'duplicate_of' };
  }
}

function viewFrom(
  link: Pick<IssueLinkRow, 'id' | 'kind' | 'sourceId' | 'targetId' | 'createdAt'>,
  source: Pick<IssueRow, 'key' | 'title' | 'status'>,
  target: Pick<IssueRow, 'key' | 'title' | 'status'>,
): IssueLinkView {
  return {
    id: link.id,
    kind: link.kind,
    sourceId: link.sourceId,
    targetId: link.targetId,
    sourceKey: source.key,
    targetKey: target.key,
    sourceTitle: source.title,
    targetTitle: target.title,
    sourceStatus: source.status,
    targetStatus: target.status,
    createdAt: link.createdAt,
  };
}

/** The current (non-ended) work order on an issue, if any. */
export async function findLiveWorkOrderForIssue(
  executor: Executor,
  issueId: number,
): Promise<typeof workOrders.$inferSelect | undefined> {
  const [row] = await executor
    .select()
    .from(workOrders)
    .where(and(eq(workOrders.issueId, issueId), notInArray(workOrders.state, [...ENDED_ORDER_STATES])))
    .limit(1);
  return row;
}

/**
 * True when this issue is an endpoint of a dependency the owner can
 * see. A review or QA step's automatic `related_to` is hidden from
 * the source's link list, so it must not block turning the source
 * into a planning container.
 */
export async function hasDependencyLink(
  executor: Executor,
  issueId: number,
): Promise<boolean> {
  const sourceIssues = alias(issues, 'dep_link_source');
  const targetIssues = alias(issues, 'dep_link_target');
  const [row] = await executor
    .select({ id: issueLinks.id })
    .from(issueLinks)
    .innerJoin(sourceIssues, eq(sourceIssues.id, issueLinks.sourceId))
    .innerJoin(targetIssues, eq(targetIssues.id, issueLinks.targetId))
    .where(
      and(
        or(eq(issueLinks.sourceId, issueId), eq(issueLinks.targetId, issueId)),
        eq(sourceIssues.kind, 'task'),
        eq(targetIssues.kind, 'task'),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export interface UnmetPredecessor {
  id: number;
  key: string;
  title: string;
  status: IssueRow['status'];
}

/**
 * Direct `blocks` predecessors of an issue that are not `done` yet.
 * A cancelled predecessor is unmet exactly like any other non-done
 * status: cancellation never satisfies the requirement.
 */
export async function loadUnmetPredecessors(
  executor: Executor,
  issueId: number,
): Promise<UnmetPredecessor[]> {
  const rows = await executor
    .select({
      id: issues.id,
      key: issues.key,
      title: issues.title,
      status: issues.status,
    })
    .from(issueLinks)
    .innerJoin(issues, eq(issues.id, issueLinks.sourceId))
    .where(and(eq(issueLinks.targetId, issueId), eq(issueLinks.kind, 'blocks')))
    .orderBy(asc(issueLinks.sourceId));
  return rows.filter((r) => r.status !== 'done');
}

/** The canonical issue this issue is a duplicate of, if a duplicate link is unresolved. */
export async function loadDuplicateCanonical(
  executor: Executor,
  issueId: number,
): Promise<{ id: number; key: string } | null> {
  const [row] = await executor
    .select({ id: issues.id, key: issues.key })
    .from(issueLinks)
    .innerJoin(issues, eq(issues.id, issueLinks.targetId))
    .where(and(eq(issueLinks.sourceId, issueId), eq(issueLinks.kind, 'duplicate_of')))
    .limit(1);
  return row ?? null;
}

/**
 * Acceptance-gate reasons for unmet scheduling requirements (5A):
 * `prerequisite_unmet` when any direct predecessor is not done, and
 * `duplicate_unresolved` while this issue is marked a duplicate. Both
 * block manual acceptance too — they are missing prerequisites, not
 * reviewer judgement calls.
 */
export async function dependencyBlockedReasons(
  executor: Executor,
  issueId: number,
): Promise<string[]> {
  const reasons: string[] = [];
  if ((await loadUnmetPredecessors(executor, issueId)).length > 0) {
    reasons.push('prerequisite_unmet');
  }
  if ((await loadDuplicateCanonical(executor, issueId)) !== null) {
    reasons.push('duplicate_unresolved');
  }
  return reasons;
}

/**
 * Hold every dependent with a live (`running`) or `submitted` order
 * after its prerequisite leaves `done` (reopen). The caller holds the
 * project lock and the predecessor's issue lock. Live attempts are
 * ended (their rows stay as history; no delivery is fabricated), the
 * order moves to `held` with reason `prerequisite_reopened` — from
 * which only supersede + fresh approval resumes work, never retry —
 * and the issue is projected to `blocked`. Accepted orders and their
 * history are never touched.
 */
export async function holdDependentsAfterPredecessorReopen(
  executor: Executor,
  predecessor: { id: number; key: string },
  actorKind: AuthorKind,
  at: Date,
): Promise<void> {
  const edges = await executor
    .select({ targetId: issueLinks.targetId })
    .from(issueLinks)
    .where(and(eq(issueLinks.sourceId, predecessor.id), eq(issueLinks.kind, 'blocks')))
    .orderBy(asc(issueLinks.targetId));
  for (const { targetId } of edges) {
    const dependent = await lockIssueRow(executor, targetId);
    const [order] = await executor
      .select()
      .from(workOrders)
      .where(
        and(
          eq(workOrders.issueId, targetId),
          sql`${workOrders.state}::text in ('running', 'submitted')`,
        ),
      )
      .for('update')
      .limit(1);
    if (!order) continue;
    if (order.state === 'running') {
      const cancelledRuns = await executor
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.orderId, order.id), eq(agentRuns.state, 'running')));
      await executor
        .update(agentRuns)
        .set({ state: 'cancelled', finishedAt: at, failureCode: 'prerequisite_reopened' })
        .where(and(eq(agentRuns.orderId, order.id), eq(agentRuns.state, 'running')));
      for (const run of cancelledRuns) {
        await insertWorkEvent(executor, {
          issueId: targetId,
          orderId: order.id,
          runId: run.id,
          kind: 'run_cancelled',
          at,
          actorKind,
          reason: 'prerequisite_reopened',
          fromState: 'running',
          toState: 'cancelled',
        });
      }
    }
    await executor
      .update(workOrders)
      .set({ state: 'held', holdReason: 'prerequisite_reopened', retryAt: null })
      .where(eq(workOrders.id, order.id));
    await insertWorkEvent(executor, {
      issueId: targetId,
      orderId: order.id,
      kind: 'order_held',
      at,
      actorKind,
      reason: 'prerequisite_reopened',
      fromState: order.state,
      toState: 'held',
    });
    await bumpContext(executor, dependent.id);
    await transitionIssue(executor, dependent, {
      actor: { kind: actorKind },
      cause: 'work_order',
      toStatus: 'blocked',
      at,
      statusPayloadExtra: {
        workOrderId: order.id,
        prerequisiteReopened: true,
        prerequisiteIssueId: predecessor.id,
        prerequisiteKey: predecessor.key,
      },
    });
  }
}

export async function assertNotContainer(
  executor: Executor,
  issue: IssueRow,
): Promise<void> {
  const [child] = await executor
    .select({ id: issues.id })
    .from(issues)
    .where(eq(issues.parentId, issue.id))
    .limit(1);
  if (child) {
    throw new ApiError(
      409,
      `Issue ${issue.key} has sub-issues and is a planning container; dependencies cannot involve a planning container`,
    );
  }
}

/**
 * Transaction-taking link insert (7B): the caller holds the project
 * lock, has validated both endpoints (same project, never
 * containers) and any graph rules, and commits once — used by
 * proposal application to wire freshly created child drafts. The
 * public `createLink` keeps its own receipted, fully validated path;
 * this helper only persists the canonical row and maps the unique
 * guard to a conflict.
 */
export async function insertIssueLinkTx(
  executor: Executor,
  link: { sourceId: number; targetId: number; kind: IssueLinkKind },
): Promise<IssueLinkRow> {
  try {
    const [row] = await executor.insert(issueLinks).values(link).returning();
    return row!;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ApiError(
        409,
        `Link ${link.sourceId} -> ${link.targetId} (${link.kind}) already exists`,
      );
    }
    throw err;
  }
}

function supersedeFirstError(issue: IssueRow, order: typeof workOrders.$inferSelect): ApiError {
  return new ApiError(
    409,
    `Issue ${issue.key} has current work order ${order.id} (${order.state}); supersede it before applying a scheduling dependency edge that changes its scope`,
  );
}

export function createIssueLinksService(db: Db, deps?: IssueLinksServiceDeps): IssueLinksService {
  // `deps.now` is accepted for signature parity with the other service
  // factories but intentionally unused: link timestamps come from DB
  // defaults, and no path here needs a caller-supplied clock.
  void deps;

  async function loadLinkView(
    executor: Pick<Db, 'select'>,
    linkId: number,
  ): Promise<IssueLinkView | null> {
    const sourceIssues = alias(issues, 'link_source_issue');
    const targetIssues = alias(issues, 'link_target_issue');
    const [row] = await executor
      .select({ link: issueLinks, source: sourceIssues, target: targetIssues })
      .from(issueLinks)
      .innerJoin(sourceIssues, eq(sourceIssues.id, issueLinks.sourceId))
      .innerJoin(targetIssues, eq(targetIssues.id, issueLinks.targetId))
      .where(eq(issueLinks.id, linkId))
      .limit(1);
    return row ? viewFrom(row.link, row.source, row.target) : null;
  }

  async function listLinks(issueId: number, ownerKey: string): Promise<IssueLinkView[]> {
    assertHumanOwner(ownerKey);
    const [issue] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    if (!issue) throw new ApiError(404, `Issue ${issueId} not found`);
    const sourceIssues = alias(issues, 'link_source_issue');
    const targetIssues = alias(issues, 'link_target_issue');
    const rows = await db
      .select({ link: issueLinks, source: sourceIssues, target: targetIssues })
      .from(issueLinks)
      .innerJoin(sourceIssues, eq(sourceIssues.id, issueLinks.sourceId))
      .innerJoin(targetIssues, eq(targetIssues.id, issueLinks.targetId))
      .where(or(eq(issueLinks.sourceId, issueId), eq(issueLinks.targetId, issueId)))
      .orderBy(asc(issueLinks.createdAt), asc(issueLinks.id));
    return rows
      .filter((r) => r.source.kind === 'task' && r.target.kind === 'task')
      .map((r) => viewFrom(r.link, r.source, r.target));
  }

  async function createLink(
    anchorIssueId: number,
    ownerKey: string,
    requestId: string,
    input: CreateIssueLinkInput,
  ): Promise<IssueLinkView> {
    assertHumanOwner(ownerKey);
    const parsed = createIssueLinkRequestSchema.safeParse({
      requestId,
      otherIssueId: input.otherIssueId,
      relation: input.relation,
    });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    if (anchorIssueId === parsed.data.otherIssueId) {
      throw new ApiError(400, 'An issue cannot be linked to itself');
    }
    const canonical = canonicalLink(
      anchorIssueId,
      parsed.data.otherIssueId,
      parsed.data.relation,
    );

    const outcome = await withReceipt<IssueLinkView>(
      db,
      {
        ownerKey,
        operation: 'create_issue_link',
        requestId: parsed.data.requestId,
        input: {
          anchorIssueId,
          otherIssueId: parsed.data.otherIssueId,
          relation: parsed.data.relation,
          ...canonical,
        },
      },
      async (tx) => {
        // Project lock first (CONTRACT order): validation, cycle
        // traversal, and the insert all serialize per project, so two
        // concurrent inverse edges cannot both commit.
        const [peek] = await tx
          .select({ projectId: issues.projectId })
          .from(issues)
          .where(eq(issues.id, anchorIssueId))
          .limit(1);
        if (!peek) throw new ApiError(404, `Issue ${anchorIssueId} not found`);
        await lockProjectRow(tx, peek.projectId);
        const [projectRow] = await tx
          .select({ executionMode: projects.executionMode })
          .from(projects)
          .where(eq(projects.id, peek.projectId))
          .limit(1);
        const managedFamily = projectRow !== undefined && projectRow.executionMode !== 'legacy';
        const lockedById = new Map<number, IssueRow>();
        for (const endpointId of [...new Set([canonical.sourceId, canonical.targetId])].sort(
          (x, y) => x - y,
        )) {
          lockedById.set(endpointId, await lockIssueRow(tx, endpointId));
        }
        const source = lockedById.get(canonical.sourceId)!;
        const target = lockedById.get(canonical.targetId)!;
        if (source.projectId !== target.projectId) {
          throw new ApiError(
            400,
            `Issues ${source.key} and ${target.key} belong to different projects; dependency links must stay within one project`,
          );
        }
        if (source.kind !== 'task' || target.kind !== 'task') {
          throw new ApiError(
            400,
            'A review or QA step cannot be a dependency, parent, or related issue',
          );
        }

        const [existing] = await tx
          .select({ id: issueLinks.id })
          .from(issueLinks)
          .where(
            and(
              eq(issueLinks.sourceId, canonical.sourceId),
              eq(issueLinks.targetId, canonical.targetId),
              eq(issueLinks.kind, canonical.kind),
            ),
          )
          .limit(1);
        if (existing) {
          throw new ApiError(
            409,
            `Link ${source.key} -> ${target.key} (${canonical.kind}) already exists`,
          );
        }

        // No dependency of any kind may involve a planning container:
        // containers are unschedulable groupings, never graph endpoints.
        await assertNotContainer(tx, source);
        await assertNotContainer(tx, target);

        if (canonical.kind === 'blocks') {
          // Cycle check: traverse existing blocks edges from the proposed
          // target; reaching the source would close a cycle. Visited ids
          // bound the walk even if legacy rows ever contained a cycle.
          const edges = await tx
            .select({ sourceId: issueLinks.sourceId, targetId: issueLinks.targetId })
            .from(issueLinks)
            .where(eq(issueLinks.kind, 'blocks'));
          const outgoing = new Map<number, number[]>();
          for (const edge of edges) {
            const list = outgoing.get(edge.sourceId) ?? [];
            list.push(edge.targetId);
            outgoing.set(edge.sourceId, list);
          }
          const visited = new Set<number>([canonical.targetId]);
          const stack = [canonical.targetId];
          while (stack.length > 0) {
            const current = stack.pop()!;
            if (current === canonical.sourceId) {
              throw new ApiError(
                409,
                `Blocking edge ${source.key} -> ${target.key} would create a cyclic blocks dependency (${target.key} already reaches ${source.key})`,
              );
            }
            for (const next of outgoing.get(current) ?? []) {
              if (!visited.has(next)) {
                visited.add(next);
                stack.push(next);
              }
            }
          }
          const dependentOrder = await findLiveWorkOrderForIssue(tx, target.id);
          if (dependentOrder) {
            const { liveOrderIsQueuedEditable } = await import('./autoQueue.js');
            if (!(await liveOrderIsQueuedEditable(tx, target.id))) {
              throw supersedeFirstError(target, dependentOrder);
            }
          }
        }

        if (canonical.kind === 'duplicate_of') {
          const [asDuplicate] = await tx
            .select({ targetId: issueLinks.targetId })
            .from(issueLinks)
            .where(
              and(eq(issueLinks.sourceId, source.id), eq(issueLinks.kind, 'duplicate_of')),
            )
            .limit(1);
          if (asDuplicate) {
            throw new ApiError(
              409,
              `Issue ${source.key} is already a duplicate of another issue; a duplicate has exactly one canonical issue (duplicate chain)`,
            );
          }
          const [targetAsDuplicate] = await tx
            .select({ targetId: issueLinks.targetId })
            .from(issueLinks)
            .where(
              and(eq(issueLinks.sourceId, target.id), eq(issueLinks.kind, 'duplicate_of')),
            )
            .limit(1);
          if (targetAsDuplicate) {
            throw new ApiError(
              409,
              `Issue ${target.key} is itself a duplicate; duplicate_of must point at the canonical issue (duplicate chain)`,
            );
          }
          const [sourceAsCanonical] = await tx
            .select({ sourceId: issueLinks.sourceId })
            .from(issueLinks)
            .where(
              and(eq(issueLinks.targetId, source.id), eq(issueLinks.kind, 'duplicate_of')),
            )
            .limit(1);
          if (sourceAsCanonical) {
            throw new ApiError(
              409,
              `Issue ${source.key} is already the canonical issue for a duplicate; marking it a duplicate would create a duplicate chain`,
            );
          }
          const dependentOrder = await findLiveWorkOrderForIssue(tx, source.id);
          if (dependentOrder) {
            const { liveOrderIsQueuedEditable } = await import('./autoQueue.js');
            if (!(await liveOrderIsQueuedEditable(tx, source.id))) {
              throw supersedeFirstError(source, dependentOrder);
            }
          }
        }

        let inserted: IssueLinkRow;
        try {
          const [row] = await tx
            .insert(issueLinks)
            .values({ ...canonical })
            .returning();
          inserted = row;
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new ApiError(
              409,
              `Link ${source.key} -> ${target.key} (${canonical.kind}) already exists`,
            );
          }
          throw err;
        }

        // A scheduling edge changes the dependent's scope: without a
        // current order (supersede was required above when one exists)
        // the scope revision advances so stale approvals conflict.
        // The edge itself is a rendered dependency fact on BOTH
        // endpoints' contexts (review fix): predecessor and dependent,
        // duplicate and canonical, each see the other in their prompt,
        // so both context versions advance here, in this transaction.
        // Legacy projects are untouched: their versions never move and
        // legacy claims ignore links entirely.
        if (!managedFamily) {
          return {
            resultRef: `issue_link:${inserted.id}`,
            value: viewFrom(inserted, source, target),
          };
        }
        if (canonical.kind === 'blocks') {
          await tx
            .update(issues)
            .set({ scopeVersion: target.scopeVersion + 1 })
            .where(eq(issues.id, target.id));
        } else if (canonical.kind === 'duplicate_of') {
          await tx
            .update(issues)
            .set({ scopeVersion: source.scopeVersion + 1 })
            .where(eq(issues.id, source.id));
        }
        for (const endpointId of [source.id, target.id].sort((a, b) => a - b)) {
          await bumpContext(tx, endpointId);
        }
        // Wake hint (7D): a scheduling edge changes dependent
        // readiness without any issue transition.
        if (canonical.kind === 'blocks' || canonical.kind === 'duplicate_of') {
          await bumpQueueRevision(tx, peek.projectId);
          const dependentId = canonical.kind === 'blocks' ? target.id : source.id;
          const { requeueIssueTx } = await import('./autoQueue.js');
          await requeueIssueTx(tx, dependentId);
        }

        return {
          resultRef: `issue_link:${inserted.id}`,
          value: viewFrom(inserted, source, target),
        };
      },
      async (executor, resultRef) => {
        const match = /^issue_link:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not an issue link`);
        const view = await loadLinkView(executor, Number(match[1]));
        if (!view) throw new ApiError(409, 'Recorded issue link no longer exists');
        return view;
      },
    );
    return outcome.value;
  }

  async function deleteLink(
    anchorIssueId: number,
    linkId: number,
    ownerKey: string,
    requestId: string,
    input: DeleteIssueLinkInput,
  ): Promise<DeleteIssueLinkResult> {
    assertHumanOwner(ownerKey);
    const parsed = deleteIssueLinkRequestSchema.safeParse({
      requestId,
      confirmUnresolved: input.confirmUnresolved ?? false,
    });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const confirmUnresolved = parsed.data.confirmUnresolved ?? false;

    const outcome = await withReceipt<DeleteIssueLinkResult>(
      db,
      {
        ownerKey,
        operation: 'delete_issue_link',
        requestId: parsed.data.requestId,
        input: { anchorIssueId, linkId, confirmUnresolved },
      },
      async (tx) => {
        const [linkPeek] = await tx
          .select()
          .from(issueLinks)
          .where(eq(issueLinks.id, linkId))
          .limit(1);
        if (!linkPeek) throw new ApiError(404, `Link ${linkId} not found`);
        const [projectPeek] = await tx
          .select({ projectId: issues.projectId })
          .from(issues)
          .where(eq(issues.id, linkPeek.sourceId))
          .limit(1);
        if (!projectPeek) throw new ApiError(404, `Link ${linkId} not found`);
        await lockProjectRow(tx, projectPeek.projectId);
        const [projectRow] = await tx
          .select({ executionMode: projects.executionMode })
          .from(projects)
          .where(eq(projects.id, projectPeek.projectId))
          .limit(1);
        const managedFamily = projectRow !== undefined && projectRow.executionMode !== 'legacy';
        const lockedById = new Map<number, IssueRow>();
        for (const endpointId of [...new Set([linkPeek.sourceId, linkPeek.targetId, anchorIssueId])].sort(
          (x, y) => x - y,
        )) {
          lockedById.set(endpointId, await lockIssueRow(tx, endpointId));
        }
        const source = lockedById.get(linkPeek.sourceId)!;
        const target = lockedById.get(linkPeek.targetId)!;
        if (anchorIssueId !== source.id && anchorIssueId !== target.id) {
          throw new ApiError(404, `Link ${linkId} not found on issue ${anchorIssueId}`);
        }

        if (linkPeek.kind === 'blocks' || linkPeek.kind === 'duplicate_of') {
          const dependent = linkPeek.kind === 'blocks' ? target : source;
          const dependentOrder = await findLiveWorkOrderForIssue(tx, dependent.id);
          if (dependentOrder) {
            const { liveOrderIsQueuedEditable } = await import('./autoQueue.js');
            if (!(await liveOrderIsQueuedEditable(tx, dependent.id))) {
              throw supersedeFirstError(dependent, dependentOrder);
            }
          }

          const unresolved =
            linkPeek.kind === 'blocks'
              ? source.status !== 'done'
                ? `predecessor ${source.key} is ${source.status}, not done`
                : null
              : `${source.key} is still marked a duplicate of ${target.key}`;
          if (unresolved !== null && !confirmUnresolved) {
            throw new ApiError(
              409,
              `Deleting link ${linkId} would silently erase an unresolved dependency requirement (${unresolved}); confirm the deletion explicitly or resolve the requirement first`,
            );
          }
        }

        await tx.delete(issueLinks).where(eq(issueLinks.id, linkId));
        // Removing a scheduling edge changes the dependent's scope; the
        // edge was a rendered fact on both endpoints, so both context
        // versions advance here too (review fix). Legacy versions
        // never move.
        if (!managedFamily) {
          return {
            resultRef: `issue_link:${linkId}`,
            value: { linkId, deleted: true as const },
          };
        }
        if (linkPeek.kind === 'blocks') {
          await tx
            .update(issues)
            .set({ scopeVersion: target.scopeVersion + 1 })
            .where(eq(issues.id, target.id));
        } else if (linkPeek.kind === 'duplicate_of') {
          await tx
            .update(issues)
            .set({ scopeVersion: source.scopeVersion + 1 })
            .where(eq(issues.id, source.id));
        }
        for (const endpointId of [source.id, target.id].sort((a, b) => a - b)) {
          await bumpContext(tx, endpointId);
        }
        // Wake hint (7D): removing a scheduling edge can make the
        // dependent ready again without any issue transition.
        if (linkPeek.kind === 'blocks' || linkPeek.kind === 'duplicate_of') {
          await bumpQueueRevision(tx, projectPeek.projectId);
          const dependentId = linkPeek.kind === 'blocks' ? target.id : source.id;
          const { requeueIssueTx } = await import('./autoQueue.js');
          await requeueIssueTx(tx, dependentId);
        }
        return {
          resultRef: `issue_link:${linkId}`,
          value: { linkId, deleted: true as const },
        };
      },
      async (_executor, resultRef) => {
        const match = /^issue_link:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not an issue link`);
        return { linkId: Number(match[1]), deleted: true as const };
      },
    );
    return outcome.value;
  }

  return { listLinks, createLink, deleteLink };
}
