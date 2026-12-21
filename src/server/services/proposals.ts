import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  comments,
  issues,
  projectFactoryProfiles,
  projectRepositories,
  projects,
  repositories,
  workOrders,
  workProposals,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { applyRefineBlock, mergeAcceptanceCriteria } from '../lib/refineMerge.js';
import { assertValidParent, insertIssueTx } from './issues.js';
import { autoQueueIssueTx } from './autoQueue.js';
import { hasDependencyLink, insertIssueLinkTx } from './issueLinks.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import { insertWorkEvent } from './workEvents.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import {
  createAutomationRunContext,
  createAutomationsService,
  type AutomationsService,
} from './automations.js';
import {
  ownerKeySchema,
  workProposalContentSchema,
  type WorkProposalChild,
  type WorkProposalContent,
  type WorkProposalState,
} from '../../shared/contracts.js';

export type ProposalRow = typeof workProposals.$inferSelect;
type IssueRow = typeof issues.$inferSelect;
type WorkOrderRow = typeof workOrders.$inferSelect;

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

const ENDED_ORDER_STATES: readonly string[] = ['accepted', 'superseded', 'cancelled'];

/** The one artifact role a refine order may require (enforced at approval). */
export const PROPOSAL_ARTIFACT_ROLE = 'proposal';

export interface ProposalRecord extends ProposalRow {
  sourceKey: string;
  childKeys: string[];
}

export interface ProposalPreview {
  proposal: ProposalRecord;
  sourceIssue: {
    id: number;
    key: string;
    title: string;
    descriptionMd: string;
    acceptanceCriteriaMd: string | null;
    status: IssueRow['status'];
    scopeVersion: number;
    contextVersion: number;
    parentId: number | null;
  };
  diff: {
    descriptionMd: { from: string | null; to: string | null; changed: boolean };
    acceptanceCriteriaMd: { from: string | null; to: string | null; changed: boolean };
    children: Array<{
      localId: string;
      title: string;
      descriptionMd: string;
      acceptanceCriteriaMd: string | null;
      repositoryIds: number[];
      criteria: string[];
      dependsOnLocalIds: string[];
    }>;
  };
  applyBlockers: string[];
}

export interface ApplyProposalResult {
  proposalId: number;
  state: 'applied';
  sourceIssueId: number;
  sourceKey: string;
  /** The source scope version the apply produced (proposal's + 1). */
  sourceScopeVersion: number;
  childIds: number[];
  childKeys: string[];
}

export interface RejectProposalResult {
  proposalId: number;
  state: 'rejected';
  sourceIssueId: number;
  sourceKey: string;
  sourceStatus: string;
  orderId: number;
}

export interface EditProposalInput {
  expectedRevision: number;
  content: WorkProposalContent;
}

export interface ProposalsServiceDeps {
  now?: () => Date;
  automations?: AutomationsService;
}

export interface ProposalsService {
  /** Owner preview: proposal, original issue, computed diff, apply blockers. */
  getPreview(proposalId: number, ownerKey: string): Promise<ProposalPreview>;
  /** Newest-first proposals recorded against one issue. */
  listForIssue(issueId: number, ownerKey: string): Promise<ProposalRecord[]>;
  /** Owner edit of a pending proposal; increments its revision. */
  editProposal(
    proposalId: number,
    ownerKey: string,
    requestId: string,
    input: EditProposalInput,
  ): Promise<ProposalRecord>;
  /**
   * Owner rejection: proposal rejected, refine order superseded,
   * source restored to backlog untouched. Never an acceptance.
   */
  rejectProposal(
    proposalId: number,
    ownerKey: string,
    requestId: string,
    input: { expectedRevision: number },
  ): Promise<RejectProposalResult>;
  /**
   * Owner application: create the child draft graph and updated source
   * in one transaction, finish the refine order as superseded, return
   * the source to backlog. Child approvals stay separate owner acts.
   */
  applyProposal(
    proposalId: number,
    ownerKey: string,
    requestId: string,
    input: { expectedScopeVersion: number; expectedRevision: number },
  ): Promise<ApplyProposalResult>;
  /**
   * System application of the proposal a refine delivery just recorded.
   * Applies only an autonomous issue's proposal with no unresolved
   * decisions and no apply blockers, in a project with a factory profile;
   * anything else stays pending for the owner. Returns null when nothing was applied (including a replay).
   */
  autoApplyForDelivery(deliveryId: number): Promise<ApplyProposalResult | null>;
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function invalidResult(message: string): ApiError {
  return new ApiError(400, message, 'INVALID_RESULT');
}

function assertHumanOwner(ownerKey: string): void {
  const parsed = ownerKeySchema.safeParse(ownerKey);
  if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
  if (!parsed.data.startsWith('user:')) {
    throw new ApiError(
      403,
      'Refinement proposals are owner-only human operations; agents may propose but never apply, edit or reject their own proposals',
    );
  }
}

/**
 * Structural soundness of the proposed child graph, independent of
 * any database state: unique local ids, dependency references that
 * name siblings in the same proposal, no self-dependency, and no
 * dependency cycle. Returns the first problem found (agent-facing at
 * submission, owner-facing at edit/apply), or null when sound. The
 * shared schema enforces the per-child bounds; this checks the graph.
 */
export function proposalGraphProblem(content: WorkProposalContent): string | null {
  const ids = content.children.map((child) => child.localId);
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return `Duplicate local child id "${id}" in the proposal`;
    seen.add(id);
  }
  const byId = new Map(content.children.map((child) => [child.localId, child]));
  for (const child of content.children) {
    for (const dep of child.dependsOnLocalIds) {
      if (dep === child.localId) {
        return `Child "${child.localId}" cannot depend on itself`;
      }
      if (!byId.has(dep)) {
        return `Child "${child.localId}" depends on unknown local id "${dep}"; dependencies may only name children in the same proposal`;
      }
    }
  }
  // Cycle check over dependsOn edges (child -> its prerequisites).
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): string | null => {
    if (visited.has(id)) return null;
    if (visiting.has(id)) return id;
    visiting.add(id);
    for (const dep of byId.get(id)?.dependsOnLocalIds ?? []) {
      const cycle = visit(dep);
      if (cycle !== null) return cycle;
    }
    visiting.delete(id);
    visited.add(id);
    return null;
  };
  for (const id of ids) {
    const cycle = visit(id);
    if (cycle !== null) {
      return `Proposed dependency graph contains a cycle involving "${cycle}"; remove the circular dependencies before submitting`;
    }
  }
  return null;
}

/**
 * Parse and validate the JSON value of a refine delivery's `proposal`
 * artifact. Any failure is `INVALID_RESULT`: the run stays live, no
 * delivery is recorded, and the agent may correct and resubmit.
 * Proposal text is never interpreted as approval — it is stored as a
 * pending suggestion keyed by the delivery.
 */
export function parseProposalArtifactValue(value: string): WorkProposalContent {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw invalidResult(
      'Proposal artifact value is not valid JSON; a refine delivery must carry one JSON proposal document',
    );
  }
  const parsed = workProposalContentSchema.safeParse(raw);
  if (!parsed.success) throw invalidResult(firstIssueMessage(parsed.error));
  const problem = proposalGraphProblem(parsed.data);
  if (problem !== null) throw invalidResult(problem);
  return parsed.data;
}

function criteriaToMarkdown(criteria: readonly string[]): string {
  return criteria.map((criterion) => `- ${criterion}`).join('\n');
}

/**
 * The acceptance-criteria text a child draft is born with: the child's
 * explicit markdown when given, else its criteria as a bullet list,
 * else null. Preview diffs use exactly this rule.
 */
function childAcceptanceCriteriaMd(child: WorkProposalChild): string | null {
  if (child.acceptanceCriteriaMd !== undefined && child.acceptanceCriteriaMd !== null) {
    return child.acceptanceCriteriaMd;
  }
  return child.criteria.length > 0 ? criteriaToMarkdown(child.criteria) : null;
}

/**
 * The source text applying a proposal writes: the agent's scope block
 * appended to the description, and missing proposed criteria appended as
 * `(agent)` bullets after the owner's own criteria.
 */
function sourceTextAfterApply(
  content: WorkProposalContent,
  source: Pick<IssueRow, 'descriptionMd' | 'acceptanceCriteriaMd'>,
): { descriptionMd: string; acceptanceCriteriaMd: string | null } {
  return {
    descriptionMd: applyRefineBlock(source.descriptionMd, content),
    acceptanceCriteriaMd: mergeAcceptanceCriteria(source.acceptanceCriteriaMd, content.criteria),
  };
}

interface ApplyBlocker {
  message: string;
  status: number;
  code?: string;
}

/**
 * Every reason applying this proposal would refuse right now, checked
 * read-only so preview and apply agree. Apply throws the first
 * blocker (422 for unresolvable references, 409 for state conflicts);
 * preview lists them all. Referential checks always run here — never
 * only at submission — because an edited proposal or a changed
 * project must not smuggle references past application.
 */
async function collectApplyBlockers(
  executor: Executor,
  args: {
    proposal: ProposalRow;
    source: IssueRow;
    order: WorkOrderRow;
    projectId: number;
  },
): Promise<ApplyBlocker[]> {
  const { proposal, source, order, projectId } = args;
  const blockers: ApplyBlocker[] = [];
  if (proposal.state !== 'pending') return blockers;
  const content = proposal.content;

  const graphProblem = proposalGraphProblem(content);
  if (graphProblem !== null) blockers.push({ message: graphProblem, status: 409 });

  if (order.state !== 'submitted') {
    blockers.push({
      message: `Refinement order ${order.id} is ${order.state}; only a proposal on a submitted refinement order can be applied`,
      status: 409,
    });
  }
  if (source.scopeVersion !== proposal.sourceScopeVersion) {
    blockers.push({
      message: `Source issue ${source.key} has moved to scope version ${source.scopeVersion} since this proposal was submitted against version ${proposal.sourceScopeVersion}; re-read the issue and request a fresh refinement instead of applying a stale proposal`,
      status: 409,
    });
  }
  if (source.parentId !== null) {
    blockers.push({
      message: `Source issue ${source.key} is itself a sub-issue; proposal children would nest below a sub-issue (single-level only)`,
      status: 409,
    });
  }
  const [existingChild] = await executor
    .select({ id: issues.id })
    .from(issues)
    .where(eq(issues.parentId, source.id))
    .limit(1);
  if (existingChild) {
    blockers.push({
      message: `Source issue ${source.key} already has sub-issues; a proposal cannot be applied over active children — remove them or reject the proposal`,
      status: 409,
    });
  }
  if (content.children.length > 0 && (await hasDependencyLink(executor, source.id))) {
    blockers.push({
      message: `Source issue ${source.key} is a dependency endpoint and cannot become a planning container; remove its scheduling dependency links before applying`,
      status: 409,
    });
  }

  // Child repositories must exist and belong to this project. The
  // proposal's repository *suggestions* are advisory only and are
  // never applied, so they are not blockers.
  const referencedRepoIds = [
    ...new Set(content.children.flatMap((child) => child.repositoryIds)),
  ].sort((a, b) => a - b);
  if (referencedRepoIds.length > 0) {
    const repoRows = await executor
      .select({ id: repositories.id })
      .from(repositories)
      .where(inArray(repositories.id, referencedRepoIds));
    const existingIds = new Set(repoRows.map((r) => r.id));
    const projectRepoRows = await executor
      .select({ repositoryId: projectRepositories.repositoryId })
      .from(projectRepositories)
      .where(eq(projectRepositories.projectId, projectId));
    const projectRepoIds = new Set(projectRepoRows.map((r) => r.repositoryId));
    for (const repoId of referencedRepoIds) {
      if (!existingIds.has(repoId)) {
        blockers.push({
          message: `Proposal references unknown repository id ${repoId}; the entire proposal is refused`,
          status: 422,
        });
      } else if (!projectRepoIds.has(repoId)) {
        blockers.push({
          message: `Proposal references repository ${repoId}, which does not belong to this project; the entire proposal is refused`,
          status: 422,
        });
      }
    }
  }

  // Candidate duplicate keys are suggestions, but an unresolvable or
  // out-of-project key makes the preview dishonest — refuse to apply
  // until the owner edits it away.
  for (const key of [...new Set(content.candidateDuplicateKeys)]) {
    const [found] = await executor
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.projectId, projectId), eq(issues.key, key)))
      .limit(1);
    if (!found) {
      blockers.push({
        message: `Candidate duplicate key "${key}" does not resolve to an issue in this project; remove or correct it before applying`,
        status: 422,
      });
    }
  }

  return blockers;
}

export function createProposalsService(
  db: Db,
  deps?: ProposalsServiceDeps,
): ProposalsService {
  const now = deps?.now ?? (() => new Date());
  const automations = deps?.automations ?? createAutomationsService(db);

  async function toRecord(
    executor: Pick<Db, 'select'>,
    row: ProposalRow,
  ): Promise<ProposalRecord> {
    const [source] = await executor
      .select({ key: issues.key })
      .from(issues)
      .where(eq(issues.id, row.issueId))
      .limit(1);
    let childKeys: string[] = [];
    if (row.appliedChildIds.length > 0) {
      const childRows = await executor
        .select({ id: issues.id, key: issues.key })
        .from(issues)
        .where(inArray(issues.id, row.appliedChildIds));
      const keyById = new Map(childRows.map((r) => [r.id, r.key]));
      childKeys = row.appliedChildIds
        .map((id) => keyById.get(id))
        .filter((key): key is string => key !== undefined);
    }
    return { ...row, sourceKey: source?.key ?? '', childKeys };
  }

  async function loadProposalRow(
    executor: Pick<Db, 'select'>,
    proposalId: number,
  ): Promise<ProposalRow> {
    const [row] = await executor
      .select()
      .from(workProposals)
      .where(eq(workProposals.id, proposalId))
      .limit(1);
    if (!row) throw new ApiError(404, `Proposal ${proposalId} not found`);
    return row;
  }

  /**
   * Lock project → source issue → proposal → order (CONTRACT order),
   * re-reading every row under lock so the apply/reject decisions
   * serialize against draft edits, submissions and lifecycle actions.
   */
  async function lockProposalContext(
    tx: Executor,
    proposalId: number,
  ): Promise<{
    proposal: ProposalRow;
    source: IssueRow;
    order: WorkOrderRow;
    project: typeof projects.$inferSelect;
  }> {
    const [peek] = await tx
      .select({ issueId: workProposals.issueId })
      .from(workProposals)
      .where(eq(workProposals.id, proposalId))
      .limit(1);
    if (!peek) throw new ApiError(404, `Proposal ${proposalId} not found`);
    const [issuePeek] = await tx
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(eq(issues.id, peek.issueId))
      .limit(1);
    if (!issuePeek) throw new ApiError(404, `Issue ${peek.issueId} not found`);
    await lockProjectRow(tx, issuePeek.projectId);
    const source = await lockIssueRow(tx, peek.issueId);
    const [proposal] = await tx
      .select()
      .from(workProposals)
      .where(eq(workProposals.id, proposalId))
      .for('update')
      .limit(1);
    if (!proposal) throw new ApiError(404, `Proposal ${proposalId} not found`);
    const [order] = await tx
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, proposal.orderId))
      .for('update')
      .limit(1);
    if (!order) throw new ApiError(404, `Work order ${proposal.orderId} not found`);
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, issuePeek.projectId))
      .limit(1);
    if (!project) throw new ApiError(404, `Project ${issuePeek.projectId} not found`);
    return { proposal, source, order, project };
  }

  async function recordFactIfNoop(
    tx: Executor,
    issueId: number,
    status: string,
    payload: Record<string, unknown>,
    changed: boolean,
    actor: 'user' | 'system' = 'user',
  ): Promise<void> {
    if (changed) return;
    await tx.insert(activities).values({
      issueId,
      kind: 'status_changed',
      actorKind: actor,
      payload: { from: status, to: status, ...payload },
    });
  }

  async function getPreview(proposalId: number, owner: string): Promise<ProposalPreview> {
    assertHumanOwner(owner);
    const proposal = await loadProposalRow(db, proposalId);
    const [source] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, proposal.issueId))
      .limit(1);
    if (!source) throw new ApiError(404, `Issue ${proposal.issueId} not found`);
    const [order] = await db
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, proposal.orderId))
      .limit(1);
    if (!order) throw new ApiError(404, `Work order ${proposal.orderId} not found`);

    const content = proposal.content;
    const { descriptionMd: nextDescription, acceptanceCriteriaMd: nextCriteria } =
      sourceTextAfterApply(content, source);
    const blockers = await collectApplyBlockers(db, {
      proposal,
      source,
      order,
      projectId: source.projectId,
    });
    return {
      proposal: await toRecord(db, proposal),
      sourceIssue: {
        id: source.id,
        key: source.key,
        title: source.title,
        descriptionMd: source.descriptionMd,
        acceptanceCriteriaMd: source.acceptanceCriteriaMd,
        status: source.status,
        scopeVersion: source.scopeVersion,
        contextVersion: source.contextVersion,
        parentId: source.parentId,
      },
      diff: {
        descriptionMd: {
          from: source.descriptionMd,
          to: nextDescription,
          changed: source.descriptionMd !== nextDescription,
        },
        acceptanceCriteriaMd: {
          from: source.acceptanceCriteriaMd,
          to: nextCriteria,
          changed: source.acceptanceCriteriaMd !== nextCriteria,
        },
        children: content.children.map((child) => ({
          localId: child.localId,
          title: child.title,
          descriptionMd: child.descriptionMd,
          acceptanceCriteriaMd: childAcceptanceCriteriaMd(child),
          repositoryIds: [...child.repositoryIds],
          criteria: [...child.criteria],
          dependsOnLocalIds: [...child.dependsOnLocalIds],
        })),
      },
      applyBlockers: blockers.map((b) => b.message),
    };
  }

  async function listForIssue(issueId: number, owner: string): Promise<ProposalRecord[]> {
    assertHumanOwner(owner);
    const [issue] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    if (!issue) throw new ApiError(404, `Issue ${issueId} not found`);
    const rows = await db
      .select()
      .from(workProposals)
      .where(eq(workProposals.issueId, issueId))
      .orderBy(desc(workProposals.id));
    const records: ProposalRecord[] = [];
    for (const row of rows) records.push(await toRecord(db, row));
    return records;
  }

  async function loadRecordByRef(
    executor: ReceiptExecutor,
    resultRef: string,
  ): Promise<ProposalRecord> {
    const match = /^work_proposal:([1-9][0-9]*)$/.exec(resultRef);
    if (!match) {
      throw new ApiError(409, `Recorded result "${resultRef}" is not a work proposal reference`);
    }
    const row = await loadProposalRow(executor, Number(match[1]));
    return toRecord(executor, row);
  }

  async function editProposal(
    proposalId: number,
    owner: string,
    requestId: string,
    input: EditProposalInput,
  ): Promise<ProposalRecord> {
    assertHumanOwner(owner);
    const parsed = workProposalContentSchema.safeParse(input.content);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const content = parsed.data;
    const problem = proposalGraphProblem(content);
    if (problem !== null) throw new ApiError(400, problem);

    const outcome = await withReceipt(
      db,
      {
        ownerKey: owner,
        operation: 'edit_work_proposal',
        requestId,
        input: { proposalId, expectedRevision: input.expectedRevision, content },
      },
      async (tx) => {
        const { proposal } = await lockProposalContext(tx, proposalId);
        if (proposal.state !== 'pending') {
          throw new ApiError(
            409,
            `Proposal ${proposalId} is ${proposal.state}; only a pending proposal can be edited`,
          );
        }
        if (input.expectedRevision !== proposal.revision) {
          throw new ApiError(
            409,
            `Stale proposal revision: expected ${input.expectedRevision}, current is ${proposal.revision}; re-read the preview before editing`,
          );
        }
        const [updated] = await tx
          .update(workProposals)
          .set({ content, revision: proposal.revision + 1 })
          .where(eq(workProposals.id, proposalId))
          .returning();
        return {
          resultRef: `work_proposal:${proposalId}`,
          value: await toRecord(tx, updated!),
        };
      },
      loadRecordByRef,
    );
    return outcome.value;
  }

  async function rejectProposal(
    proposalId: number,
    owner: string,
    requestId: string,
    input: { expectedRevision: number },
  ): Promise<RejectProposalResult> {
    assertHumanOwner(owner);
    const outcome = await withReceipt<RejectProposalResult>(
      db,
      {
        ownerKey: owner,
        operation: 'reject_work_proposal',
        requestId,
        input: { proposalId, expectedRevision: input.expectedRevision },
      },
      async (tx) => {
        const { proposal, source, order } = await lockProposalContext(tx, proposalId);
        if (proposal.state !== 'pending') {
          throw new ApiError(
            409,
            `Proposal ${proposalId} is already ${proposal.state}; it cannot be rejected again`,
          );
        }
        if (input.expectedRevision !== proposal.revision) {
          throw new ApiError(
            409,
            `Stale proposal revision: expected ${input.expectedRevision}, current is ${proposal.revision}; re-read the preview before rejecting`,
          );
        }
        const at = now();
        // Terminal writer (pending → rejected): reject and apply are
        // the only pending→terminal transitions, and both re-check
        // `pending` under the proposal lock above, so a second call
        // can never rewrite a decided proposal.
        await tx
          .update(workProposals)
          .set({ state: 'rejected' })
          .where(eq(workProposals.id, proposalId));
        // Guarded supersede, reachable rather than dead: a generic
        // supersede/cancel can end the refinement order while its
        // proposal is pending, so only supersede a live order here.
        if (!ENDED_ORDER_STATES.includes(order.state)) {
          await tx
            .update(workOrders)
            .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
            .where(eq(workOrders.id, order.id));
          await insertWorkEvent(tx, {
            issueId: source.id,
            orderId: order.id,
            kind: 'order_superseded',
            at,
            actorKind: 'user',
            reason: 'proposal_rejected',
            fromState: order.state,
            toState: 'superseded',
          });
        }
        // Restoring the draft is context-visible; its scope did not
        // change, so only the context version advances.
        await bumpContext(tx, source.id);
        const result = await transitionIssue(tx, source, {
          actor: { kind: 'user' },
          cause: 'work_order',
          toStatus: 'backlog',
          toAssigneeKind: 'unassigned',
          at,
          statusPayloadExtra: {
            workOrderId: order.id,
            proposalId,
            refinementRejected: true,
          },
        });
        await recordFactIfNoop(
          tx,
          source.id,
          source.status,
          { workOrderId: order.id, proposalId, refinementRejected: true },
          result.changed,
        );
        return {
          resultRef: `work_proposal:${proposalId}`,
          value: {
            proposalId,
            state: 'rejected' as const,
            sourceIssueId: source.id,
            sourceKey: source.key,
            sourceStatus: result.after.status,
            orderId: order.id,
          },
        };
      },
      async (executor, resultRef) => {
        const record = await loadRecordByRef(executor, resultRef);
        const [sourceRow] = await executor
          .select({ status: issues.status })
          .from(issues)
          .where(eq(issues.id, record.issueId))
          .limit(1);
        return {
          proposalId: record.id,
          state: 'rejected' as const,
          sourceIssueId: record.issueId,
          sourceKey: record.sourceKey,
          sourceStatus: sourceRow?.status ?? 'backlog',
          orderId: record.orderId,
        };
      },
    );
    return outcome.value;
  }

  /**
   * Shared by the owner apply and the automatic apply: the caller holds the
   * proposal locks, has verified the pending state and found no blockers.
   */
  async function applyProposalCore(
    tx: Executor,
    args: {
      proposal: ProposalRow;
      source: IssueRow;
      order: WorkOrderRow;
      actor: 'user' | 'system';
    },
  ): Promise<ApplyProposalResult> {
    const { proposal, source, order } = args;
    const content = proposal.content;
    const at = now();

    // Finish the refinement order as superseded — applying is not
    // acceptance, so no accepted fact is written. This also ends
    // the live order that would otherwise bar the source from
    // becoming a planning container below.
    await tx
      .update(workOrders)
      .set({ state: 'superseded', endedAt: at, retryAt: null, holdReason: null })
      .where(eq(workOrders.id, order.id));
    await insertWorkEvent(tx, {
      issueId: source.id,
      orderId: order.id,
      kind: 'order_superseded',
      at,
      actorKind: args.actor,
      reason: 'proposal_applied',
      fromState: order.state,
      toState: 'superseded',
    });

    // The source returns as an updated, refined draft: the scope block
    // is appended to the owner's description and missing criteria are
    // appended as `(agent)` bullets. Description, criteria and the new
    // child graph are scope facts, so the scope version advances
    // exactly once here.
    const next = sourceTextAfterApply(content, source);
    await tx
      .update(issues)
      .set({
        descriptionMd: next.descriptionMd,
        acceptanceCriteriaMd: next.acceptanceCriteriaMd,
        scopeVersion: source.scopeVersion + 1,
        refinedAt: at,
      })
      .where(eq(issues.id, source.id));

    const summaryLines = [
      `Refinement proposal #${proposal.id} applied ${args.actor === 'user' ? 'by the owner' : 'automatically'}.`,
      '',
      `Objective: ${content.objective}`,
    ];
    if (content.nonGoals.length > 0) {
      summaryLines.push('', 'Non-goals:', ...content.nonGoals.map((line) => `- ${line}`));
    }
    if (content.unresolvedDecisions.length > 0) {
      summaryLines.push(
        '',
        'Unresolved decisions:',
        ...content.unresolvedDecisions.map((line) => `- ${line}`),
      );
    }
    if (content.testPlan.trim() !== '') {
      summaryLines.push('', `Test plan: ${content.testPlan}`);
    }
    await tx.insert(comments).values({
      issueId: source.id,
      authorKind: args.actor,
      bodyMd: summaryLines.join('\n'),
    });

    // Child drafts are created through the shared tx core
    // (counter, activities, family bumps) under the validated
    // parent; every check that can fail ran above, so a failure
    // here still rolls the whole application back atomically.
    const parent = await assertValidParent(tx, source.id, source.projectId);
    const createdByLocalId = new Map<string, IssueRow>();
    const childIds: number[] = [];
    const childKeys: string[] = [];
    for (const child of content.children) {
      const inserted = await insertIssueTx(
        tx,
        {
          projectId: source.projectId,
          title: child.title,
          descriptionMd: child.descriptionMd,
          acceptanceCriteriaMd: childAcceptanceCriteriaMd(child),
          repositoryIds: [...child.repositoryIds],
          parent,
          refinedAt: at,
        },
        undefined,
        args.actor,
      );
      createdByLocalId.set(child.localId, inserted);
      childIds.push(inserted.id);
      childKeys.push(inserted.key);
    }
    for (const child of content.children) {
      const target = createdByLocalId.get(child.localId)!;
      for (const depLocalId of child.dependsOnLocalIds) {
        const predecessor = createdByLocalId.get(depLocalId)!;
        await insertIssueLinkTx(tx, {
          sourceId: predecessor.id,
          targetId: target.id,
          kind: 'blocks',
        });
      }
    }
    for (const childId of childIds) {
      await autoQueueIssueTx(tx, childId);
    }

    // Terminal writer (pending → applied); see rejectProposal for
    // the shared pending-only guard invariant.
    await tx
      .update(workProposals)
      .set({ state: 'applied', appliedChildIds: childIds, appliedAt: at })
      .where(eq(workProposals.id, proposal.id));

    await bumpContext(tx, source.id);
    const result = await transitionIssue(tx, source, {
      actor: { kind: args.actor },
      cause: 'work_order',
      toStatus: 'backlog',
      toAssigneeKind: 'unassigned',
      at,
      statusPayloadExtra: {
        workOrderId: order.id,
        proposalId: proposal.id,
        refinementApplied: true,
        childKeys,
      },
    });
    await recordFactIfNoop(
      tx,
      source.id,
      source.status,
      { workOrderId: order.id, proposalId: proposal.id, refinementApplied: true, childKeys },
      result.changed,
      args.actor,
    );
    if (childIds.length === 0) await autoQueueIssueTx(tx, source.id);
    return {
      proposalId: proposal.id,
      state: 'applied' as const,
      sourceIssueId: source.id,
      sourceKey: source.key,
      sourceScopeVersion: proposal.sourceScopeVersion + 1,
      childIds,
      childKeys,
    };
  }

  async function runChildCreatedAutomations(childIds: number[]): Promise<void> {
    if (childIds.length === 0) return;
    const ctx = createAutomationRunContext();
    for (const childId of childIds) {
      try {
        await automations.runForEvent({ type: 'issue_created', issueId: childId }, ctx);
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
  }

  async function autoApplyForDelivery(deliveryId: number): Promise<ApplyProposalResult | null> {
    const [row] = await db
      .select({ id: workProposals.id })
      .from(workProposals)
      .where(eq(workProposals.deliveryId, deliveryId))
      .limit(1);
    if (!row) return null;
    // The pending state under the proposal lock is the exactly-once guard:
    // a second call finds it applied and does nothing. Receipts are not
    // used because their owner keys are limited to users and tokens.
    const applied = await db.transaction(async (tx) => {
      const { proposal, source, order, project } = await lockProposalContext(tx, row.id);
      if (proposal.state !== 'pending') return null;
      if (source.startMode !== 'autonomous') return null;
      const [profile] = await tx
        .select({ projectId: projectFactoryProfiles.projectId })
        .from(projectFactoryProfiles)
        .where(eq(projectFactoryProfiles.projectId, project.id))
        .limit(1);
      if (!profile) return null;
      if (proposal.content.unresolvedDecisions.length > 0) return null;
      const blockers = await collectApplyBlockers(tx, {
        proposal,
        source,
        order,
        projectId: project.id,
      });
      if (blockers.length > 0) return null;
      return applyProposalCore(tx, { proposal, source, order, actor: 'system' });
    });
    if (applied !== null) await runChildCreatedAutomations(applied.childIds);
    return applied;
  }

  async function applyProposal(
    proposalId: number,
    owner: string,
    requestId: string,
    input: { expectedScopeVersion: number; expectedRevision: number },
  ): Promise<ApplyProposalResult> {
    assertHumanOwner(owner);
    let createdChildIds: number[] = [];
    const outcome = await withReceipt<ApplyProposalResult>(
      db,
      {
        ownerKey: owner,
        operation: 'apply_work_proposal',
        requestId,
        input: {
          proposalId,
          expectedScopeVersion: input.expectedScopeVersion,
          expectedRevision: input.expectedRevision,
        },
      },
      async (tx) => {
        const { proposal, source, order, project } = await lockProposalContext(tx, proposalId);
        if (proposal.state !== 'pending') {
          throw new ApiError(
            409,
            `Proposal ${proposalId} is already ${proposal.state}; it cannot be applied again`,
          );
        }
        if (input.expectedRevision !== proposal.revision) {
          throw new ApiError(
            409,
            `Stale proposal revision: expected ${input.expectedRevision}, current is ${proposal.revision}; re-read the preview before applying`,
          );
        }
        if (input.expectedScopeVersion !== source.scopeVersion) {
          throw new ApiError(
            409,
            `Stale scope version for issue ${source.key}: expected ${input.expectedScopeVersion}, current is ${source.scopeVersion}; re-read the issue and preview before applying`,
          );
        }
        const blockers = await collectApplyBlockers(tx, {
          proposal,
          source,
          order,
          projectId: project.id,
        });
        const first = blockers[0];
        if (first) throw new ApiError(first.status, first.message);

        const applied = await applyProposalCore(tx, {
          proposal,
          source,
          order,
          actor: 'user',
        });
        createdChildIds = applied.childIds;
        return { resultRef: `work_proposal:${proposalId}`, value: applied };
      },
      async (executor, resultRef) => {
        const record = await loadRecordByRef(executor, resultRef);
        return {
          proposalId: record.id,
          state: 'applied' as const,
          sourceIssueId: record.issueId,
          sourceKey: record.sourceKey,
          sourceScopeVersion: record.sourceScopeVersion + 1,
          childIds: [...record.appliedChildIds],
          childKeys: record.childKeys,
        };
      },
    );

    // Child creation is the standard `issue_created` hook, fired once
    // post-commit (never on replay). In managed projects rules may
    // only label/prioritize/note — they can never approve or start
    // the drafts this application just created.
    if (!outcome.replayed) await runChildCreatedAutomations(createdChildIds);
    return outcome.value;
  }

  return {
    getPreview,
    listForIssue,
    editProposal,
    rejectProposal,
    applyProposal,
    autoApplyForDelivery,
  };
}

export type { WorkProposalState };
