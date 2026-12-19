import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  comments,
  issueLinks,
  issuePullRequests,
  issueQuestions,
  issueRepositories,
  issues,
  projectRepositories,
  projectFactoryProfiles,
  projects,
  pullRequests,
  repositories,
  workOrders,
} from '../db/schema.js';
import type { GitHubAppClient } from '../github/client.js';
import { agentTokenAttribution, type AgentTokenActor } from '../lib/attribution.js';
import {
  createAutomationRunContext,
  createAutomationsService,
  type AutomationEvent,
  type AutomationsService,
} from './automations.js';
import { ApiError } from '../lib/errors.js';
import { buildInstructionBlock, buildManagedPreviewInstructions } from '../lib/instructions.js';
import { insertIssueQuestionRow } from '../lib/questions.js';
import { loadDirectLinkNeighborIds, lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import { insertWorkEvent } from './workEvents.js';
import {
  findLiveWorkOrderForIssue,
  hasDependencyLink,
  holdDependentsAfterPredecessorReopen,
} from './issueLinks.js';
import { countSubIssues, maybeCompleteParent, type SubIssueCounts } from '../lib/subIssues.js';
import {
  addCommentRequestSchema,
  answerQuestionRequestSchema,
  askQuestionRequestSchema,
  completeIssueRequestSchema,
  createIssueRequestSchema,
  setIssueRepositoriesRequestSchema,
  updateIssueRequestSchema,
  type AssigneeKind,
  type AuthorKind,
  type ExecutionMode,
  type IssueStatus,
  type Priority,
  type StartMode,
} from '../../shared/contracts.js';

export type { AssigneeKind, AuthorKind, IssueStatus, Priority };

export interface CreateIssueInput {
  projectId: number;
  title: string;
  descriptionMd?: string;
  acceptanceCriteriaMd?: string | null;
  priority?: Priority;
  labels?: string[];
  assigneeKind?: AssigneeKind;
  repositoryIds?: number[];
  parentId?: number | null;
  // Omitted uses the project's factory-profile defaultStartMode, or
  // `autonomous` when no profile exists. Not inherited from the parent.
  startMode?: StartMode;
  // Service-only (not part of `createIssueRequestSchema`): who is creating
  // the issue. MCP passes 'agent'; the REST route passes 'user'. Recorded
  // on the `created` activity so the inbox can derive agent-created issues.
  actorKind?: AuthorKind;
}

export interface ListIssuesFilters {
  projectId?: number;
  status?: IssueStatus;
  repositoryId?: number;
  assigneeKind?: AssigneeKind;
  search?: string;
}

export interface UpdateIssuePatch {
  title?: string;
  descriptionMd?: string;
  acceptanceCriteriaMd?: string | null;
  status?: IssueStatus;
  priority?: Priority;
  labels?: string[];
  assigneeKind?: AssigneeKind;
  // Service-only conditional release (MCP `if_claimed_at`): ISO stamp of
  // the claim being released. Stripped by `updateIssueRequestSchema`, so
  // it is read off the raw patch like `actorKind` below. Only valid with
  // `status: 'todo'`; see the conditional-release guard in `updateIssue`.
  ifClaimedAt?: string | null;
  // TB-3: number attaches as a sub-issue of that parent; null detaches.
  parentId?: number | null;
  // Service-only (stripped by `updateIssueRequestSchema`): who is applying
  // the patch, recorded on any `status_changed` activity. MCP passes
  // 'agent'; REST defaults to 'user'.
  actorKind?: AuthorKind;
}

export interface AddCommentInput {
  authorKind: AuthorKind;
  bodyMd: string;
  // Service-only: marks the comment as an agent completion report (only
  // `completeIssue` sets this). Recorded as an `agent_completed` activity
  // pointing at the comment so the inbox can tell completions apart from
  // plain agent comments when deriving items.
  completion?: boolean;
}

export interface CompleteIssueInput {
  summary: string;
  pullRequestUrls?: string[];
}

export interface AskQuestionInput {
  questionMd: string;
  options?: string[];
  recommendedDefaultMd?: string | null;
}

export interface AnswerQuestionInput {
  answerMd: string;
  answeredByKind?: AuthorKind;
}

export interface IssuesServiceDeps {
  githubClient?: Pick<GitHubAppClient, 'getPullRequest'>;
  now?: () => Date;
  automations?: AutomationsService;
}

/** A claim without a heartbeat for this long can be reclaimed by another agent. */
export const STALE_CLAIM_MS = 15 * 60 * 1000;

export type Issue = typeof issues.$inferSelect;
export type Comment = typeof comments.$inferSelect;
export type IssueQuestion = typeof issueQuestions.$inferSelect;
export type Activity = typeof activities.$inferSelect;
export type Repository = typeof repositories.$inferSelect;
export type PullRequest = typeof pullRequests.$inferSelect;

export type TimelineItem =
  | { kind: 'comment'; comment: Comment }
  | { kind: 'activity'; activity: Activity };

export interface IssueRelations {
  repositories: Repository[];
  pullRequests: PullRequest[];
  parentKey: string | null;
  subIssueCounts: SubIssueCounts;
  // The owning project's execution mode (4C), so REST/MCP list
  // consumers can skip managed-family work explicitly.
  executionMode: ExecutionMode;
}

export type IssueListItem = Issue & IssueRelations;

export type IssueDetail = IssueListItem & {
  timeline: TimelineItem[];
  subIssues: IssueListItem[];
};

export interface IssueContextSummary {
  key: string;
  title: string;
  status: IssueStatus;
}

export interface IssueContext {
  issue: {
    key: string;
    title: string;
    descriptionMd: string;
    acceptanceCriteriaMd: string | null;
    status: IssueStatus;
    priority: Priority;
  };
  repositories: Array<{
    id: number;
    slug: string;
    name: string;
    githubFullName: string | null;
    folderHint: string | null;
    defaultBranch: string;
  }>;
  pullRequests: Array<{ state: string; url: string; branch: string | null }>;
  pendingQuestion: IssueQuestion | null;
  lastAnsweredQuestion: IssueQuestion | null;
  recentComments: Comment[];
  instruction: string;
  parent: IssueContextSummary | null;
  siblings: IssueContextSummary[];
  subIssues: IssueContextSummary[];
  subIssueCounts: SubIssueCounts;
}

export interface IssuesService {
  createIssue(input: CreateIssueInput, actor?: AgentTokenActor): Promise<IssueDetail>;
  listIssues(filters: ListIssuesFilters): Promise<IssueListItem[]>;
  getIssueByKey(key: string): Promise<IssueDetail>;
  getIssueContext(key: string): Promise<IssueContext>;
  updateIssue(
    id: number,
    patch: UpdateIssuePatch,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail>;
  setIssueRepositories(issueId: number, repositoryIds: number[]): Promise<IssueDetail>;
  addComment(
    issueId: number,
    input: AddCommentInput,
    actor?: AgentTokenActor,
  ): Promise<Comment>;
  claimIssue(key: string, actor?: AgentTokenActor): Promise<IssueDetail>;
  heartbeatIssue(key: string): Promise<IssueDetail>;
  completeIssue(
    key: string,
    input: CompleteIssueInput,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail>;
  askQuestion(key: string, input: AskQuestionInput): Promise<IssueQuestion>;
  answerQuestion(key: string, input: AnswerQuestionInput): Promise<IssueQuestion>;
  answerQuestionById(
    issueId: number,
    questionId: number,
    input: AnswerQuestionInput,
  ): Promise<IssueQuestion>;
  listQuestions(issueId: number): Promise<IssueQuestion[]>;
  deleteIssue(id: number): Promise<void>;
}

type IssueRow = typeof issues.$inferSelect;
type ActivityKind = Activity['kind'];

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function dedupe(ids: number[]): number[] {
  return [...new Set(ids)];
}

function normalizeKey(key: string): string {
  return key.trim().toUpperCase();
}

async function assertRepositoriesExist(executor: Executor, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = await executor
    .select({ id: repositories.id })
    .from(repositories)
    .where(inArray(repositories.id, ids));
  const found = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new ApiError(422, `Unknown repository id(s): ${missing.join(', ')}`);
  }
}

async function insertActivity(
  executor: Executor,
  issueId: number,
  kind: ActivityKind,
  payload: Record<string, unknown>,
  actorKind: AuthorKind | null = null,
): Promise<void> {
  await executor.insert(activities).values({ issueId, kind, actorKind, payload });
}

async function loadRelations(executor: Executor, row: IssueRow): Promise<IssueRelations> {
  const issueId = row.id;
  const repoRows = await executor
    .select({ repository: repositories })
    .from(issueRepositories)
    .innerJoin(repositories, eq(issueRepositories.repositoryId, repositories.id))
    .where(eq(issueRepositories.issueId, issueId))
    .orderBy(asc(repositories.id));
  const prRows = await executor
    .select({ pullRequest: pullRequests })
    .from(issuePullRequests)
    .innerJoin(pullRequests, eq(issuePullRequests.pullRequestId, pullRequests.id))
    .where(eq(issuePullRequests.issueId, issueId))
    .orderBy(asc(pullRequests.id));
  const childRows = await executor
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.parentId, issueId));
  let parentKey: string | null = null;
  if (row.parentId !== null) {
    const [parent] = await executor
      .select({ key: issues.key })
      .from(issues)
      .where(eq(issues.id, row.parentId))
      .limit(1);
    parentKey = parent?.key ?? null;
  }
  return {
    repositories: repoRows.map((r) => r.repository),
    pullRequests: prRows.map((r) => r.pullRequest),
    parentKey,
    subIssueCounts: countSubIssues(childRows.map((c) => c.status)),
    executionMode: await loadExecutionMode(executor, row.projectId),
  };
}

function toContextSummary(row: IssueRow): IssueContextSummary {
  return { key: row.key, title: row.title, status: row.status };
}

/**
 * Validates a proposed parent for single-level sub-issues (TB-3). Rejects
 * (400) a sub under a sub, self-parenting, parenting an issue that already
 * has sub-issues, and cross-project parents. Returns the parent row.
 */
export async function assertValidParent(
  executor: Executor,
  parentId: number,
  projectId: number,
  childId?: number,
): Promise<IssueRow> {
  if (childId !== undefined && parentId === childId) {
    throw new ApiError(400, 'An issue cannot be a sub-issue of itself');
  }
  const [parent] = await executor
    .select()
    .from(issues)
    .where(eq(issues.id, parentId))
    .limit(1);
  if (!parent) throw new ApiError(404, `Issue ${parentId} not found`);
  if (parent.parentId !== null) {
    throw new ApiError(
      400,
      `Issue ${parent.key} is a sub-issue and cannot have sub-issues (single-level only)`,
    );
  }
  if (parent.projectId !== projectId) {
    throw new ApiError(400, 'A sub-issue must belong to the same project as its parent');
  }
  if (childId !== undefined) {
    const [child] = await executor
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.parentId, childId))
      .limit(1);
    if (child) {
      throw new ApiError(
        400,
        'An issue with sub-issues cannot become a sub-issue (single-level only)',
      );
    }
  }
  // Attaching anything under `parent` converts it into a planning
  // container (5A): a dependency endpoint and an active approved leaf
  // must never silently become one — containers are unschedulable, so
  // the conversion is refused while either fact holds.
  const parentLiveOrder = await findLiveWorkOrderForIssue(executor, parent.id);
  if (parentLiveOrder) {
    throw new ApiError(
      409,
      `Issue ${parent.key} has a current approved work order (${parentLiveOrder.state}) and cannot become a planning container; stop, cancel or supersede it before attaching sub-issues`,
    );
  }
  if (await hasDependencyLink(executor, parent.id)) {
    throw new ApiError(
      409,
      `Issue ${parent.key} is a dependency endpoint and cannot become a planning container; remove its scheduling dependency links before attaching sub-issues`,
    );
  }
  return parent;
}

async function loadTimeline(executor: Executor, issueId: number): Promise<TimelineItem[]> {
  const [commentRows, activityRows] = await Promise.all([
    executor
      .select()
      .from(comments)
      .where(eq(comments.issueId, issueId))
      .orderBy(asc(comments.createdAt), asc(comments.id)),
    executor
      .select()
      .from(activities)
      .where(eq(activities.issueId, issueId))
      .orderBy(asc(activities.createdAt), asc(activities.id)),
  ]);
  const timeline: TimelineItem[] = [
    ...commentRows.map((comment): TimelineItem => ({ kind: 'comment', comment })),
    ...activityRows.map((activity): TimelineItem => ({ kind: 'activity', activity })),
  ];
  const timeOf = (item: TimelineItem): number =>
    item.kind === 'comment'
      ? item.comment.createdAt.getTime()
      : item.activity.createdAt.getTime();
  const idOf = (item: TimelineItem): number =>
    item.kind === 'comment' ? item.comment.id : item.activity.id;
  timeline.sort((a, b) => timeOf(a) - timeOf(b) || idOf(a) - idOf(b));
  return timeline;
}

async function loadQuestions(executor: Executor, issueId: number): Promise<IssueQuestion[]> {
  return executor
    .select()
    .from(issueQuestions)
    .where(eq(issueQuestions.issueId, issueId))
    .orderBy(desc(issueQuestions.createdAt), desc(issueQuestions.id));
}

async function withRelations(
  executor: Executor,
  row: IssueRow,
): Promise<IssueListItem> {
  return { ...row, ...(await loadRelations(executor, row)) };
}

async function loadSubIssueRows(executor: Executor, parentId: number): Promise<IssueRow[]> {
  return executor
    .select()
    .from(issues)
    .where(eq(issues.parentId, parentId))
    .orderBy(asc(issues.id));
}

async function toDetail(executor: Executor, row: IssueRow): Promise<IssueDetail> {
  const subRows = await loadSubIssueRows(executor, row.id);
  const subIssues: IssueListItem[] = [];
  for (const subRow of subRows) {
    subIssues.push(await withRelations(executor, subRow));
  }
  return {
    ...(await withRelations(executor, row)),
    timeline: await loadTimeline(executor, row.id),
    subIssues,
  };
}

async function findIssueById(executor: Executor, id: number): Promise<IssueRow> {
  const [row] = await executor.select().from(issues).where(eq(issues.id, id)).limit(1);
  if (!row) throw new ApiError(404, `Issue ${id} not found`);
  return row;
}

/** Current project execution mode; `paused` counts as managed-family throughout. */
async function loadExecutionMode(
  executor: Executor,
  projectId: number,
): Promise<ExecutionMode> {
  const [row] = await executor
    .select({ executionMode: projects.executionMode })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return (row?.executionMode ?? 'legacy') as ExecutionMode;
}

/**
 * Project-lock-first mode read for the legacy key-addressed writers
 * (heartbeat/ask/complete, 4C carry-forward): peek only locates the
 * immutable project id, then the project row is locked before the
 * issue row so the mode decision serializes against the 4C mode
 * switch (which takes the same project lock first) instead of racing
 * a switch that commits between an unlocked mode read and the write.
 */
async function lockProjectForIssueKey(
  tx: Executor,
  normalizedKey: string,
): Promise<void> {
  if (!normalizedKey) return;
  const [peek] = await tx
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(eq(issues.key, normalizedKey))
    .limit(1);
  if (peek) await lockProjectRow(tx, peek.projectId);
}

async function findLiveWorkOrder(executor: Executor, issueId: number) {
  const [row] = await executor
    .select()
    .from(workOrders)
    .where(
      and(
        eq(workOrders.issueId, issueId),
        sql`${workOrders.state} NOT IN ('accepted', 'superseded', 'cancelled')`,
      ),
    )
    .limit(1);
  return row;
}

function managedDenied(key: string, detail: string): ApiError {
  return new ApiError(
    409,
    `Issue ${key} is in a managed project: ${detail}. Use the managed work-order operations (approve/stop/cancel/supersede) instead of legacy tools`,
    'NOT_ELIGIBLE',
  );
}

/** `findIssueById` under a row lock (conditional-release matching). */
async function findIssueByIdLocked(tx: Executor, id: number): Promise<IssueRow> {
  const [row] = await tx.select().from(issues).where(eq(issues.id, id)).for('update').limit(1);
  if (!row) throw new ApiError(404, `Issue ${id} not found`);
  return row;
}

/**
 * True when this question's ask is what moved the issue to `blocked`.
 * New asks stamp the `status_changed` activity with the question id;
 * legacy rows share the ask transaction timestamp with the question.
 * A question asked while the issue was already blocked (free-form) has
 * no such activity, so answering it must not return the issue to todo.
 */
async function askBlockedTheIssue(
  executor: Executor,
  issueId: number,
  question: { id: number; createdAt: Date },
): Promise<boolean> {
  const rows = await executor
    .select()
    .from(activities)
    .where(and(eq(activities.issueId, issueId), eq(activities.kind, 'status_changed')))
    .orderBy(desc(activities.createdAt), desc(activities.id));
  return rows.some((row) => {
    const payload = (row.payload ?? {}) as { to?: unknown; questionId?: unknown };
    if (payload.to !== 'blocked') return false;
    if (payload.questionId === question.id) return true;
    return (
      payload.questionId === undefined &&
      row.createdAt.getTime() === question.createdAt.getTime()
    );
  });
}

async function findIssueByKey(executor: Executor, rawKey: string): Promise<IssueRow> {
  const key = normalizeKey(rawKey);
  const [row] = key
    ? await executor.select().from(issues).where(eq(issues.key, key)).limit(1)
    : [];
  if (!row) throw new ApiError(404, `Issue ${normalizeKey(rawKey) || rawKey} not found`);
  return row;
}

/**
 * `findIssueByKey` under a row lock: serializes askQuestion against
 * concurrent asks/claims so the one-open-question check and the blocked
 * transition observe a stable status (same rationale as claimIssue).
 */
async function findIssueByKeyLocked(tx: Executor, normalizedKey: string): Promise<IssueRow> {
  const [row] = normalizedKey
    ? await tx
        .select()
        .from(issues)
        .where(eq(issues.key, normalizedKey))
        .for('update')
        .limit(1)
    : [];
  if (!row) throw new ApiError(404, `Issue ${normalizedKey} not found`);
  return row;
}

function escapeLike(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

async function resolveCreateStartMode(
  tx: Executor,
  projectId: number,
  explicit: StartMode | undefined,
): Promise<StartMode> {
  if (explicit !== undefined) return explicit;
  const [profile] = await tx
    .select({ defaultStartMode: projectFactoryProfiles.defaultStartMode })
    .from(projectFactoryProfiles)
    .where(eq(projectFactoryProfiles.projectId, projectId))
    .limit(1);
  return profile?.defaultStartMode ?? 'autonomous';
}

/**
 * Transaction-taking issue creation core (5C): counter allocation,
 * repository validation, the row + `created` activity, family bumps
 * for a sub-issue parent, and repository links — everything the
 * public `createIssue` does inside its transaction, factored so the
 * run-fenced follow-up capture (`runs.ts`) can mint an issue inside
 * ITS transaction (run lock -> issue -> link) instead of duplicating
 * the counter/activity logic. The caller resolves repository
 * precedence (explicit / parent / project defaults / approved scope)
 * and validates any parent beforehand; post-commit automations stay
 * the caller's job, fired once after commit.
 */
export interface InsertIssueTxInput {
  projectId: number;
  title: string;
  descriptionMd?: string;
  acceptanceCriteriaMd?: string | null;
  priority?: Priority;
  labels?: string[];
  assigneeKind?: AssigneeKind;
  startMode?: StartMode;
  /** Explicit, already-resolved repository ids (deduped here). */
  repositoryIds: number[];
  /** Pre-validated parent row, or null for a top-level issue. */
  parent: IssueRow | null;
}

export async function insertIssueTx(
  tx: Executor,
  input: InsertIssueTxInput,
  actor: AgentTokenActor | undefined,
  actorKind: AuthorKind,
): Promise<IssueRow> {
  const repositoryIds = dedupe(input.repositoryIds);
  await assertRepositoriesExist(tx, repositoryIds);

  const [project] = await tx
    .update(projects)
    .set({ issueCounter: sql`${projects.issueCounter} + 1` })
    .where(eq(projects.id, input.projectId))
    .returning();
  if (!project) throw new ApiError(404, `Project ${input.projectId} not found`);
  const key = `${project.keyPrefix}-${project.issueCounter}`;

  const parent = input.parent;
  const startMode = await resolveCreateStartMode(tx, input.projectId, input.startMode);
  const [inserted] = await tx
    .insert(issues)
    .values({
      projectId: input.projectId,
      key,
      title: input.title,
      descriptionMd: input.descriptionMd ?? '',
      acceptanceCriteriaMd: input.acceptanceCriteriaMd ?? null,
      // A sub inherits priority/labels from its parent when the caller
      // omits them; an explicit value (including []) always wins.
      priority: input.priority ?? parent?.priority ?? 'none',
      labels: input.labels ?? (parent !== null ? [...parent.labels] : []),
      assigneeKind: input.assigneeKind ?? 'unassigned',
      startMode,
      parentId: parent?.id ?? null,
    })
    .returning();

  await insertActivity(tx, inserted.id, 'created', agentTokenAttribution(actor), actorKind);
  // A new sub-issue changes its parent's sub-issue list and every
  // existing sibling's sibling list (5B family adjacency, review
  // fix): parent and siblings advance in this transaction
  // (no-op for legacy projects, whose counters never move).
  if (parent !== null) {
    const siblingRows = await tx
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(eq(issues.parentId, parent.id), sql`${issues.id} <> ${inserted.id}`),
      );
    const familyIds = [parent.id, ...siblingRows.map((row) => row.id)].sort(
      (a, b) => a - b,
    );
    for (const familyId of familyIds) {
      await bumpContext(tx, familyId);
    }
  }
  if (repositoryIds.length > 0) {
    await tx
      .insert(issueRepositories)
      .values(repositoryIds.map((repositoryId) => ({ issueId: inserted.id, repositoryId })));
    await insertActivity(tx, inserted.id, 'repo_linked', { repositoryIds }, actorKind);
  }
  return inserted;
}

export function createIssuesService(db: Db, deps?: IssuesServiceDeps): IssuesService {
  const now = deps?.now ?? (() => new Date());
  const automations = deps?.automations ?? createAutomationsService(db);

  // Automations run after the primary mutation commits, so an automation
  // failure never undoes or fails the originating REST/MCP/service
  // operation (the engine also logs-and-skips per rule). All events from
  // one operation share a run context: the same rule cannot apply twice
  // and the per-event action cap spans the whole cascade.
  async function runAutomations(events: AutomationEvent[]): Promise<void> {
    if (events.length === 0) return;
    const ctx = createAutomationRunContext();
    for (const event of events) {
      try {
        await automations.runForEvent(event, ctx);
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
  }

  async function createIssue(
    input: CreateIssueInput,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const parsed = createIssueRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const parentId = data.parentId ?? null;
    // Read off the raw input: the request schema strips `actorKind`, and an
    // omitted actor means the default REST/user path.
    const actorKind: AuthorKind = input.actorKind ?? (actor !== undefined ? 'agent' : 'user');

    const row = await db.transaction(async (tx) => {
      // Parent validation runs before the counter moves so a rejected
      // sub-issue create never burns an issue number (same for repos).
      // The project lock comes first when a parent is named so the
      // container guards in assertValidParent serialize against link
      // creation under the same lock (5A).
      if (parentId !== null) await lockProjectRow(tx, data.projectId);
      const parent =
        parentId !== null
          ? await assertValidParent(tx, parentId, data.projectId)
          : null;
      // Repository precedence: an explicit list (including []) always wins;
      // omitted IDs inherit from the parent for a sub-issue, else from the
      // project's default repositories for a root issue. Both joins are read
      // in repository-id order inside this transaction, before the counter
      // moves, so an unknown explicit id still fails without burning a key.
      let repositoryIds: number[];
      if (data.repositoryIds !== undefined) {
        repositoryIds = dedupe(data.repositoryIds);
      } else if (parent !== null) {
        const parentRepos = await tx
          .select({ repositoryId: issueRepositories.repositoryId })
          .from(issueRepositories)
          .where(eq(issueRepositories.issueId, parent.id))
          .orderBy(asc(issueRepositories.repositoryId));
        repositoryIds = parentRepos.map((r) => r.repositoryId);
      } else {
        const projectRepos = await tx
          .select({ repositoryId: projectRepositories.repositoryId })
          .from(projectRepositories)
          .where(eq(projectRepositories.projectId, data.projectId))
          .orderBy(asc(projectRepositories.repositoryId));
        repositoryIds = projectRepos.map((r) => r.repositoryId);
      }
      // Counter, row, activities and links live in the shared core
      // (5C) so follow-up capture mints issues identically inside its
      // own run-locked transaction; repository existence is asserted
      // there, still before the counter moves.
      return insertIssueTx(
        tx,
        {
          projectId: data.projectId,
          title: data.title,
          descriptionMd: data.descriptionMd,
          acceptanceCriteriaMd: data.acceptanceCriteriaMd,
          priority: data.priority,
          labels: data.labels,
          assigneeKind: data.assigneeKind,
          startMode: data.startMode,
          repositoryIds,
          parent,
        },
        actor,
        actorKind,
      );
    });

    await runAutomations([{ type: 'issue_created', issueId: row.id }]);
    // Reload: automations may have changed fields after the insert.
    return toDetail(db, await findIssueById(db, row.id));
  }

  async function listIssues(filters: ListIssuesFilters): Promise<IssueListItem[]> {
    const conditions = [];
    if (filters.projectId !== undefined) {
      conditions.push(eq(issues.projectId, filters.projectId));
    }
    if (filters.status !== undefined) {
      conditions.push(eq(issues.status, filters.status));
    }
    if (filters.assigneeKind !== undefined) {
      conditions.push(eq(issues.assigneeKind, filters.assigneeKind));
    }
    if (filters.repositoryId !== undefined) {
      conditions.push(
        sql`exists (select 1 from ${issueRepositories} where ${issueRepositories.issueId} = ${issues.id} and ${issueRepositories.repositoryId} = ${filters.repositoryId})`,
      );
    }
    const search = filters.search?.trim();
    if (search) {
      const pattern = `%${escapeLike(search)}%`;
      // Partial key matches too (e.g. "TB-1" finds TB-12), not only exact
      // keys — the palette searches as the user types a key prefix.
      conditions.push(
        or(
          ilike(issues.title, pattern),
          ilike(issues.descriptionMd, pattern),
          ilike(issues.key, pattern),
        ),
      );
    }

    const rows = await db
      .select()
      .from(issues)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(issues.id));

    const items: IssueListItem[] = [];
    for (const row of rows) {
      items.push(await withRelations(db, row));
    }
    return items;
  }

  async function getIssueByKey(key: string): Promise<IssueDetail> {
    const row = await findIssueByKey(db, key);
    return toDetail(db, row);
  }

  async function getIssueContext(key: string): Promise<IssueContext> {
    const detail = await getIssueByKey(key);
    const allComments = detail.timeline
      .filter((t): t is { kind: 'comment'; comment: Comment } => t.kind === 'comment')
      .map((t) => t.comment);
    const questions = await loadQuestions(db, detail.id);
    let parent: IssueContextSummary | null = null;
    let siblings: IssueContextSummary[] = [];
    if (detail.parentId !== null) {
      const [parentRow] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, detail.parentId))
        .limit(1);
      parent = parentRow ? toContextSummary(parentRow) : null;
      const siblingRows = await loadSubIssueRows(db, detail.parentId);
      siblings = siblingRows
        .filter((r) => r.id !== detail.id)
        .map(toContextSummary);
    }
    return {
      issue: {
        key: detail.key,
        title: detail.title,
        descriptionMd: detail.descriptionMd,
        acceptanceCriteriaMd: detail.acceptanceCriteriaMd,
        status: detail.status,
        priority: detail.priority,
      },
      repositories: detail.repositories.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        githubFullName: r.githubFullName,
        folderHint: r.folderHint,
        defaultBranch: r.defaultBranch,
      })),
      pullRequests: detail.pullRequests.map((pr) => ({
        state: pr.state,
        url: pr.url,
        branch: pr.branch,
      })),
      pendingQuestion: questions.find((q) => q.status === 'open') ?? null,
      lastAnsweredQuestion: questions.find((q) => q.status === 'answered') ?? null,
      recentComments: allComments.slice(-10),
      // Plain context loading is read-only and never claims work (3A):
      // on managed-family projects the instruction must not send the
      // reader down the legacy claim flow the legacy block describes.
      instruction:
        (await loadExecutionMode(db, detail.projectId)) === 'legacy'
          ? buildInstructionBlock(detail.key)
          : buildManagedPreviewInstructions(detail.key),
      parent,
      siblings,
      subIssues: detail.subIssues.map(toContextSummary),
      subIssueCounts: detail.subIssueCounts,
    };
  }

  /**
   * Conditional release guard (legacy runner retry only): the patch may
   * only set `status: 'todo'`, and only when the locked row is still the
   * exact claim being released — `in_progress`, agent-assigned, matching
   * claim stamp, no open question, no completion since the claim, and no
   * open PR. Any mismatch leaves state untouched (409) for owner review;
   * this is a cancellation guard, not proof of ownership.
   */
  async function assertConditionalRelease(
    tx: Executor,
    existing: IssueRow,
    data: ReturnType<typeof updateIssueRequestSchema.parse>,
    rawStamp: string | null,
  ): Promise<void> {
    const refused = (detail: string): ApiError =>
      new ApiError(
        409,
        `Issue ${existing.key} conditional release refused: ${detail}; leave the issue for owner review`,
      );
    const otherFields = [
      data.title !== undefined,
      data.descriptionMd !== undefined,
      data.acceptanceCriteriaMd !== undefined,
      data.priority !== undefined,
      data.labels !== undefined,
      data.assigneeKind !== undefined,
      data.parentId !== undefined,
    ].some(Boolean);
    if (data.status !== 'todo' || otherFields) {
      throw new ApiError(
        400,
        'Conditional release (if_claimed_at) may only set status to todo',
      );
    }
    if (rawStamp === null || rawStamp.trim() === '') throw refused('claim stamp is missing');
    const stamp = new Date(rawStamp);
    if (Number.isNaN(stamp.getTime())) {
      throw new ApiError(400, 'if_claimed_at must be an ISO timestamp');
    }
    if (existing.status !== 'in_progress') {
      throw refused(`status is ${existing.status}, not in_progress`);
    }
    if (existing.assigneeKind !== 'agent') {
      throw refused(`assignee is ${existing.assigneeKind}, not agent`);
    }
    if (existing.claimedAt === null) throw refused('claim stamp is missing on the issue');
    if (existing.claimedAt.getTime() !== stamp.getTime()) {
      throw refused('claim stamp does not match the current claim');
    }
    const [openQuestion] = await tx
      .select({ id: issueQuestions.id })
      .from(issueQuestions)
      .where(
        and(eq(issueQuestions.issueId, existing.id), eq(issueQuestions.status, 'open')),
      )
      .for('update')
      .limit(1);
    if (openQuestion) throw refused('a question is open');
    const [completion] = await tx
      .select({ id: activities.id })
      .from(activities)
      .where(
        and(
          eq(activities.issueId, existing.id),
          eq(activities.kind, 'agent_completed'),
          sql`${activities.createdAt} >= ${existing.claimedAt}`,
        ),
      )
      .limit(1);
    if (completion) throw refused('the issue completed since the claim');
    const [openPr] = await tx
      .select({ id: pullRequests.id })
      .from(issuePullRequests)
      .innerJoin(pullRequests, eq(issuePullRequests.pullRequestId, pullRequests.id))
      .where(
        and(eq(issuePullRequests.issueId, existing.id), eq(pullRequests.state, 'open')),
      )
      .limit(1);
    if (openPr) throw refused('an open PR is linked');
  }

  async function updateIssue(
    id: number,
    patch: UpdateIssuePatch,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const parsed = updateIssueRequestSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const actorKind: AuthorKind = patch.actorKind ?? (actor !== undefined ? 'agent' : 'user');
    // Read off the raw patch: the request schema strips `ifClaimedAt`.
    const ifClaimedAtRaw = patch.ifClaimedAt;

    let beforeStatus: IssueStatus | undefined;
    let beforeAssigneeKind: AssigneeKind | undefined;
    const row = await db.transaction(async (tx) => {
      // Project lock before the issue row (the shared hierarchy order):
      // competing child completions serialize here, then everything is
      // re-read under lock. The peek only reads the immutable projectId.
      const peek = await findIssueById(tx, id);
      await lockProjectRow(tx, peek.projectId);
      const existing = await findIssueByIdLocked(tx, id);
      beforeStatus = existing.status;
      beforeAssigneeKind = existing.assigneeKind;
      // Managed guards (2B): while a live work order exists, protected
      // scope/status/assignment fields are frozen — priority and labels
      // stay editable. Without an order, managed issues still refuse
      // completion-like moves and conditional release; scope edits bump
      // scopeVersion below. Legacy projects are untouched by all of this.
      const mode = await loadExecutionMode(tx, existing.projectId);
      const managed = mode !== 'legacy';
      const liveOrder = managed ? await findLiveWorkOrder(tx, id) : undefined;
      if (managed) {
        const protectedPresent =
          data.title !== undefined ||
          data.descriptionMd !== undefined ||
          data.acceptanceCriteriaMd !== undefined ||
          data.status !== undefined ||
          data.assigneeKind !== undefined ||
          data.parentId !== undefined;
        if (liveOrder && protectedPresent) {
          throw managedDenied(
            existing.key,
            `work order ${liveOrder.id} (${liveOrder.state}) is current, so scope, status and assignment edits are refused; stop, cancel or supersede the order first`,
          );
        }
        if (!liveOrder && (data.status === 'done' || data.status === 'review')) {
          throw managedDenied(
            existing.key,
            'generic completion-like status moves are refused; managed completion requires a submitted delivery and human acceptance',
          );
        }
        // A managed parent is a planning container with no order to
        // accept: its terminal move (done or cancelled) happens only
        // through the explicit acknowledge-children operation (4C),
        // which names the exact child and cancelled-child ids. An
        // ordinary patch to `cancelled` here would bypass that check.
        if (!liveOrder && data.status === 'cancelled') {
          const [child] = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.parentId, id))
            .limit(1);
          if (child) {
            throw managedDenied(
              existing.key,
              'a managed parent with sub-issues is closed by acknowledging its exact terminal children (acknowledge-children), not by an ordinary status patch',
            );
          }
        }
        if (!liveOrder && ifClaimedAtRaw !== undefined) {
          throw managedDenied(existing.key, 'conditional release is a legacy-claim operation and is unavailable');
        }
      }
      if (ifClaimedAtRaw !== undefined) {
        await assertConditionalRelease(tx, existing, data, ifClaimedAtRaw);
      }

      const updates: Partial<IssueRow> = {};
      if (data.title !== undefined) updates.title = data.title;
      if (data.descriptionMd !== undefined) updates.descriptionMd = data.descriptionMd;
      if (data.acceptanceCriteriaMd !== undefined) {
        updates.acceptanceCriteriaMd = data.acceptanceCriteriaMd;
      }
      if (data.priority !== undefined) updates.priority = data.priority;
      if (data.labels !== undefined) updates.labels = data.labels;
      if (data.parentId !== undefined) {
        if (data.parentId !== null) {
          await assertValidParent(tx, data.parentId, existing.projectId, id);
        }
        updates.parentId = data.parentId;
      }

      // A real scope change (title/description/criteria) advances the
      // scope revision so a stale approval conflicts instead of silently
      // approving different work; family moves advance only the context
      // revision — for the issue and both adjacent families (5B family
      // adjacency, review fix): a move changes the old/new parents'
      // sub-issue lists and every sibling's sibling list, and a child
      // title edit renders in those same lists. Status/assignment
      // changes are context-visible as well. When a patch changes the
      // status for real, `transitionIssue` below bumps the (new) family
      // itself, so the bump sets here cover the old family always and
      // the new family only on the no-status-change paths — exactly
      // once each. All bumps go through the one helper in this
      // transaction. No-ops and legacy projects never bump.
      // Priority ownership (5C-a) and title-driven child bumps
      // (5C-b) are layered on below; status-driven child bumps are
      // owned by `transitionIssue`, mirroring its parent/sibling set.
      let bumpIds: number[] = [];
      const familyQueryParents = new Set<number>();
      let childBumpIds: number[] = [];
      let neighborBumpIds: number[] = [];
      if (managed) {
        // Priority is rendered in every managed prompt header and
        // stays editable under a live order (5C-a), so a real priority
        // change advances the issue's own version exactly once —
        // merged into the deduped bump set below, never the family
        // (parent/sibling lines do not render priority).
        if (data.priority !== undefined && data.priority !== existing.priority) {
          bumpIds.push(id);
        }
      }
      if (managed && !liveOrder) {
        const titleChanged = data.title !== undefined && data.title !== existing.title;
        const scopeChanged =
          titleChanged ||
          (data.descriptionMd !== undefined && data.descriptionMd !== existing.descriptionMd) ||
          (data.acceptanceCriteriaMd !== undefined &&
            data.acceptanceCriteriaMd !== existing.acceptanceCriteriaMd);
        const familyChanged =
          data.parentId !== undefined && data.parentId !== existing.parentId;
        const statusChanged = data.status !== undefined && data.status !== existing.status;
        const assigneeChanged =
          data.assigneeKind !== undefined && data.assigneeKind !== existing.assigneeKind;
        const statusOrAssigneeChanged = statusChanged || assigneeChanged;
        if (scopeChanged) {
          updates.scopeVersion = existing.scopeVersion + 1;
          bumpIds = [id];
        }
        if (familyChanged) {
          bumpIds.push(id);
          if (existing.parentId !== null) familyQueryParents.add(existing.parentId);
          if (!statusChanged && data.parentId !== undefined && data.parentId !== null) {
            familyQueryParents.add(data.parentId);
          }
        } else if (!scopeChanged && statusOrAssigneeChanged) {
          bumpIds = [id];
        }
        if (titleChanged && !statusChanged && existing.parentId !== null) {
          familyQueryParents.add(existing.parentId);
        }
        // Downward adjacency for titles (5C-b): direct children render
        // this issue's `Parent issue:` line, so a parent title edit
        // advances every child in this transaction. On a combined
        // title+status patch the status-driven downward bump inside
        // `transitionIssue` below already covers the children, so
        // this set stays empty there — exactly once either way.
        if (titleChanged && !statusChanged) {
          const childRows = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.parentId, id));
          childBumpIds = childRows.map((row) => row.id);
          // Link-neighbor adjacency for titles (gate I-2): direct
          // link endpoints render this issue's title in their
          // dependency facts. Status-driven neighbor bumps are
          // owned by `transitionIssue`, so this set stays empty on
          // combined title+status patches — exactly once either way,
          // deduped below against the self/family/child sets.
          neighborBumpIds = await loadDirectLinkNeighborIds(tx, id);
        }
      }

      let current = existing;
      if (Object.keys(updates).length > 0) {
        [current] = await tx.update(issues).set(updates).where(eq(issues.id, id)).returning();
      }
      const bumpedOnce = new Set<number>();
      for (const bumpId of [...new Set(bumpIds)].sort((a, b) => a - b)) {
        await bumpContext(tx, bumpId);
        bumpedOnce.add(bumpId);
      }
      if (familyQueryParents.size > 0) {
        // Sibling sets are read after the update above settled the new
        // parentage, so old-family and new-family lists are exact.
        const familyIds = [...familyQueryParents];
        for (const familyParentId of [...familyQueryParents]) {
          const siblingRows = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.parentId, familyParentId),
                sql`${issues.id} <> ${id}`,
              ),
            );
          familyIds.push(...siblingRows.map((row) => row.id));
        }
        for (const familyId of [...new Set(familyIds)].sort((a, b) => a - b)) {
          if (bumpedOnce.has(familyId)) continue;
          await bumpContext(tx, familyId);
          bumpedOnce.add(familyId);
        }
      }
      for (const childId of [...new Set(childBumpIds)].sort((a, b) => a - b)) {
        if (bumpedOnce.has(childId)) continue;
        await bumpContext(tx, childId);
        bumpedOnce.add(childId);
      }
      for (const neighborId of [...new Set(neighborBumpIds)].sort((a, b) => a - b)) {
        if (bumpedOnce.has(neighborId)) continue;
        await bumpContext(tx, neighborId);
        bumpedOnce.add(neighborId);
      }

      // Status/assignment (and the lease stamps that ride with them) go
      // through the shared transition helper: a manual move into
      // in_progress stamps nothing, leaving in_progress or agent
      // assignment clears the lease, and a manual terminal move
      // withdraws any open question.
      if (data.status !== undefined || data.assigneeKind !== undefined) {
        const result = await transitionIssue(tx, current, {
          actor: { kind: actorKind, token: actor },
          cause: 'manual',
          toStatus: data.status,
          toAssigneeKind: data.assigneeKind,
          at: now(),
        });
        current = result.after;
      }
      // Reopen (5A): leaving `done` invalidates every dependent that
      // was acquired or submitted against this prerequisite, inside
      // the same project-locked transaction, so acceptance can never
      // race ahead of the hold.
      if (beforeStatus === 'done' && current.status !== 'done') {
        // Immutable reopen fact (6B): starts the accepted cycle's
        // seven-day reopen window and, with the new cycle it enables,
        // the next work cycle. Recorded only on an actual move out of
        // done, in this same transaction.
        const [lastAccepted] = await tx
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(and(eq(workOrders.issueId, id), eq(workOrders.state, 'accepted')))
          .orderBy(desc(workOrders.acceptedAt), desc(workOrders.id))
          .limit(1);
        await insertWorkEvent(tx, {
          issueId: id,
          orderId: lastAccepted?.id ?? null,
          kind: 'issue_reopened',
          at: now(),
          actorKind,
          fromState: 'done',
          toState: current.status,
        });
        await holdDependentsAfterPredecessorReopen(
          tx,
          { id: existing.id, key: existing.key },
          actorKind,
          now(),
        );
      }
      // Rollup (TB-3): check both the old and new parent so a terminal
      // transition, an attach, and a detach that leaves only terminal subs
      // all complete their parent. Manual completion of a parent never
      // touches its subs — this only ever moves the parent to done.
      for (const affectedParentId of new Set([existing.parentId, current.parentId])) {
        await maybeCompleteParent(tx, affectedParentId);
      }
      return current;
    });

    // Deterministic event order for one patch: the status change first,
    // then an assignee-becomes-agent transition (`agent_claimed`).
    const events: AutomationEvent[] = [];
    if (
      data.status !== undefined &&
      beforeStatus !== undefined &&
      data.status !== beforeStatus
    ) {
      events.push({ type: 'status_changed', issueId: id, from: beforeStatus, to: data.status });
    }
    if (data.assigneeKind === 'agent' && beforeAssigneeKind !== undefined && beforeAssigneeKind !== 'agent') {
      events.push({ type: 'agent_claimed', issueId: id });
    }
    await runAutomations(events);
    return toDetail(db, await findIssueById(db, row.id));
  }

  async function setIssueRepositories(
    issueId: number,
    repositoryIds: number[],
  ): Promise<IssueDetail> {
    const parsed = setIssueRepositoriesRequestSchema.safeParse({ repositoryIds });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const ids = dedupe(parsed.data.repositoryIds);

    const row = await db.transaction(async (tx) => {
      const peek = await findIssueById(tx, issueId);
      await lockProjectRow(tx, peek.projectId);
      const existing = await findIssueByIdLocked(tx, issueId);
      await assertRepositoriesExist(tx, ids);
      // Repository links are approved scope in managed mode: frozen while
      // a live order exists, and a real change without one bumps the
      // scope revision like any other scope edit (2B).
      const mode = await loadExecutionMode(tx, existing.projectId);
      let resultRow = existing;
      if (mode !== 'legacy') {
        const liveOrder = await findLiveWorkOrder(tx, issueId);
        if (liveOrder) {
          throw managedDenied(
            existing.key,
            `work order ${liveOrder.id} (${liveOrder.state}) is current, so repository changes are refused; stop, cancel or supersede the order first`,
          );
        }
        const currentLinks = await tx
          .select({ repositoryId: issueRepositories.repositoryId })
          .from(issueRepositories)
          .where(eq(issueRepositories.issueId, issueId));
        const currentIds = currentLinks.map((l) => l.repositoryId).sort((a, b) => a - b);
        const nextIds = [...ids].sort((a, b) => a - b);
        if (JSON.stringify(currentIds) !== JSON.stringify(nextIds)) {
          const [bumped] = await tx
            .update(issues)
            .set({ scopeVersion: existing.scopeVersion + 1 })
            .where(eq(issues.id, issueId))
            .returning();
          await bumpContext(tx, issueId);
          resultRow = bumped;
        }
      }
      await tx.delete(issueRepositories).where(eq(issueRepositories.issueId, issueId));
      if (ids.length > 0) {
        await tx
          .insert(issueRepositories)
          .values(ids.map((repositoryId) => ({ issueId, repositoryId })));
      }
      await insertActivity(tx, issueId, 'repo_linked', { repositoryIds: ids }, 'user');
      return resultRow;
    });

    return toDetail(db, row);
  }

  async function addComment(
    issueId: number,
    input: AddCommentInput,
    actor?: AgentTokenActor,
  ): Promise<Comment> {
    // v1: the comments table has no metadata column, so the calling token's
    // identity cannot ride on the comment row without a schema change —
    // `authorKind` is the attribution the timeline contract carries today.
    // The actor param keeps the mutating-call shape uniform with
    // claim/complete/create, whose activity payloads do record it.
    void actor;
    const parsed = addCommentRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));

    const inserted = await db.transaction(async (tx) => {
      // Project lock first, then the issue row (5B): comments are
      // context-visible on managed issues, so the insert and the
      // `bumpContext` advance commit atomically under the same lock a
      // `get_work_context` snapshot takes — an equal-version refresh
      // can never miss a committed comment. Legacy issues keep the
      // plain insert (the bump helper no-ops their inert counters).
      const peek = await findIssueById(tx, issueId);
      await lockProjectRow(tx, peek.projectId);
      const lockedIssue = await lockIssueRow(tx, issueId);
      // Completion-marked comments are the legacy completion act
      // (completeIssue checks the mode in its own short transaction,
      // then writes through here): re-read the mode under the project
      // lock held above so a flip in that gap cannot record an
      // `agent_completed` fact on managed work (Fix A). Plain comments
      // stay allowed on managed issues, as below.
      if (input.completion && (await loadExecutionMode(tx, lockedIssue.projectId)) !== 'legacy') {
        throw managedDenied(lockedIssue.key, 'legacy completion cannot complete managed work');
      }
      const [row] = await tx
        .insert(comments)
        .values({
          issueId,
          authorKind: parsed.data.authorKind ?? 'user',
          bodyMd: parsed.data.bodyMd,
        })
        .returning();
      await bumpContext(tx, issueId);
      if (input.completion) {
        // Same transaction as the comment, so a completion report can never
        // land half-marked: the inbox derives agent-completion items from
        // this activity and plain agent-comment items from comments that
        // have no such activity.
        await insertActivity(tx, issueId, 'agent_completed', { commentId: row.id }, 'agent');
      }
      return row;
    });

    // Only agent comments trigger; user/github/system comments never do
    // (automation `system` comments are inserted directly by the engine).
    if (inserted.authorKind === 'agent') {
      await runAutomations([
        { type: 'agent_comment', issueId, commentId: inserted.id },
      ]);
    }
    return inserted;
  }

  async function claimIssue(
    key: string,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const normalized = normalizeKey(key);
    let beforeStatus: IssueStatus | undefined;
    const row = await db.transaction(async (tx) => {
      // Managed projects refuse legacy claims outright (2B) — even
      // without a current order, an old claim must never start managed
      // work. Peek only for the project lock/mode; the locked re-read
      // below remains authoritative for the transition itself.
      const [peek] = normalized
        ? await tx
            .select({ projectId: issues.projectId })
            .from(issues)
            .where(eq(issues.key, normalized))
            .limit(1)
        : [];
      if (peek) {
        await lockProjectRow(tx, peek.projectId);
      }
      // Lock the row so `existing.status` below is the status this claim
      // actually transitions from (activity payload + 409 message), not a
      // stale read taken before a concurrent status change.
      const [existing] = normalized
        ? await tx
            .select()
            .from(issues)
            .where(eq(issues.key, normalized))
            .for('update')
            .limit(1)
        : [];
      if (!existing) {
        throw new ApiError(404, `Issue ${normalized || key} not found`);
      }
      beforeStatus = existing.status;
      if ((await loadExecutionMode(tx, existing.projectId)) !== 'legacy') {
        throw managedDenied(normalized, 'legacy claims cannot start managed work');
      }
      // An open question refuses the claim even when the status was moved
      // to todo/backlog manually: only answering the structured question
      // (which returns a question-blocked issue to todo) reopens claiming.
      const [openQuestion] = await tx
        .select({ id: issueQuestions.id })
        .from(issueQuestions)
        .where(
          and(eq(issueQuestions.issueId, existing.id), eq(issueQuestions.status, 'open')),
        )
        .for('update')
        .limit(1);
      if (openQuestion) {
        throw new ApiError(
          409,
          `Issue ${normalized} cannot be claimed from status ${existing.status} while a question is open`,
        );
      }
      // The row lock above is the guard: only a backlog/todo row is
      // claimable, or an in_progress row reclaimable as a stale agent
      // claim. Reclaim requires explicit claim evidence — agent
      // assignment plus both lease stamps with an old heartbeat. Legacy
      // rows with unknown provenance (no stamps, however old their
      // updated_at) are never guessed at; they need a human reset first.
      const stamp = now();
      const staleBefore = new Date(stamp.getTime() - STALE_CLAIM_MS);
      const reclaimable =
        existing.status === 'in_progress' &&
        existing.assigneeKind === 'agent' &&
        existing.claimedAt !== null &&
        existing.heartbeatAt !== null &&
        existing.heartbeatAt.getTime() < staleBefore.getTime();
      const claimable =
        existing.status === 'backlog' || existing.status === 'todo' || reclaimable;
      if (!claimable) {
        throw new ApiError(
          409,
          existing.status === 'in_progress'
            ? `Issue ${normalized} cannot be claimed from status ${existing.status}: no stale agent claim to reclaim (reset to todo for owner review)`
            : `Issue ${normalized} cannot be claimed from status ${existing.status}`,
        );
      }
      const result = await transitionIssue(tx, existing, {
        actor: { kind: 'agent', token: actor },
        cause: 'claim',
        toStatus: 'in_progress',
        toAssigneeKind: 'agent',
        at: stamp,
        stampClaim: true,
        statusPayloadExtra:
          existing.status === 'in_progress' ? { reclaimed: true } : {},
      });
      return result.after;
    });

    // A successful claim is an `agent_claimed` event (and, like
    // `updateIssue`, the status change evaluates first). One shared run
    // context bounds the whole claim cascade.
    const events: AutomationEvent[] = [];
    if (beforeStatus !== undefined && beforeStatus !== 'in_progress') {
      events.push({
        type: 'status_changed',
        issueId: row.id,
        from: beforeStatus,
        to: 'in_progress',
      });
    }
    events.push({ type: 'agent_claimed', issueId: row.id });
    await runAutomations(events);
    return toDetail(db, await findIssueById(db, row.id));
  }

  async function heartbeatIssue(key: string): Promise<IssueDetail> {
    const normalized = normalizeKey(key);
    const row = await db.transaction(async (tx) => {
      // Unknown keys still 404 (findIssueByKeyLocked); a known issue only
      // heartbeats when an accepted agent claim is actually live —
      // in_progress, agent-assigned, and stamped. Manual in_progress work
      // has no claim to extend and conflicts instead of growing a lease.
      // The project lock comes first (4C carry-forward) so the managed
      // refusal below cannot race a mode switch.
      await lockProjectForIssueKey(tx, normalized);
      const existing = await findIssueByKeyLocked(tx, normalized);
      if ((await loadExecutionMode(tx, existing.projectId)) !== 'legacy') {
        throw managedDenied(normalized, 'legacy heartbeats do not extend managed runs; use the managed run heartbeat');
      }
      if (
        existing.status !== 'in_progress' ||
        existing.assigneeKind !== 'agent' ||
        existing.claimedAt === null
      ) {
        throw new ApiError(
          409,
          `Issue ${normalized} cannot be heartbeated from status ${existing.status}`,
        );
      }
      const [updated] = await tx
        .update(issues)
        .set({ heartbeatAt: now() })
        .where(eq(issues.id, existing.id))
        .returning();
      return updated;
    });

    return toDetail(db, row);
  }

  async function completeIssue(
    key: string,
    input: CompleteIssueInput,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const parsed = completeIssueRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const normalized = normalizeKey(key);
    // Managed completion is a submitted delivery, never this legacy
    // summary-completion — refused (before any PR linking) even when no
    // work order is current. The mode read is project-lock-first (4C
    // carry-forward): peek → project lock → issue lock → mode, inside
    // one short transaction, so it cannot race the mode switch the way
    // the previous unlocked reads on `db` could. (The link/comment
    // writes below keep their pre-existing per-step transactions; a
    // switch attempted mid-completion still sees this issue's legacy
    // claim/blockers under its own project lock, and the completion
    // comment re-reads the mode under its own project lock — Fix A.)
    const existing = await db.transaction(async (tx) => {
      if (!normalized) throw new ApiError(404, `Issue ${key} not found`);
      await lockProjectForIssueKey(tx, normalized);
      const locked = await findIssueByKeyLocked(tx, normalized);
      if ((await loadExecutionMode(tx, locked.projectId)) !== 'legacy') {
        throw managedDenied(normalized, 'legacy completion cannot complete managed work');
      }
      return locked;
    });

    // URLs link first: linking is idempotent (upsert + PK-ignore link +
    // activity only on a new link), so a failed link persists no summary
    // comment and a retry cannot duplicate it.
    const urls = parsed.data.pullRequestUrls ?? [];
    if (urls.length > 0) {
      // Loaded lazily so this module and the PR service never form an
      // ESM import cycle.
      const specifier: string = './pullRequests.js';
      const mod = (await import(specifier)) as {
        createPullRequestsService: (
          serviceDb: Db,
          serviceDeps?: IssuesServiceDeps,
        ) => {
          linkPullRequestByUrl: (
            issueKey: string,
            linkInput: { url: string; repositoryId?: number; actorKind?: AuthorKind },
            actor?: AgentTokenActor,
          ) => Promise<unknown>;
        };
      };
      const prService = mod.createPullRequestsService(db, {
        githubClient: deps?.githubClient,
      });
      for (const url of urls) {
        await prService.linkPullRequestByUrl(normalized, { url, actorKind: 'agent' }, actor);
      }
    }

    await addComment(
      existing.id,
      { authorKind: 'agent', bodyMd: parsed.data.summary, completion: true },
      actor,
    );

    return getIssueByKey(normalized);
  }

  async function askQuestion(key: string, input: AskQuestionInput): Promise<IssueQuestion> {
    const parsed = askQuestionRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const normalized = normalizeKey(key);

    return db.transaction(async (tx) => {
      // Project lock first (4C carry-forward), then the issue lock, so
      // the managed refusal below serializes against the mode switch.
      await lockProjectForIssueKey(tx, normalized);
      const existing = await findIssueByKeyLocked(tx, normalized);
      // Unscoped legacy questions cannot drive managed work (2B); the
      // run-scoped question path arrives with managed runs.
      if ((await loadExecutionMode(tx, existing.projectId)) !== 'legacy') {
        throw managedDenied(normalized, 'unscoped legacy questions are unavailable for managed issues');
      }
      if (existing.status === 'done' || existing.status === 'cancelled') {
        throw new ApiError(
          409,
          `Issue ${normalized} cannot ask a question from status ${existing.status}`,
        );
      }
      const [open] = await tx
        .select({ id: issueQuestions.id })
        .from(issueQuestions)
        .where(
          and(
            eq(issueQuestions.issueId, existing.id),
            eq(issueQuestions.status, 'open'),
          ),
        )
        .limit(1);
      if (open) {
        throw new ApiError(409, `Issue ${normalized} already has an open question`);
      }
      const inserted = await insertIssueQuestionRow(tx, {
        issueId: existing.id,
        authorKind: 'agent',
        questionMd: data.questionMd,
        options: data.options ?? [],
        recommendedDefaultMd: data.recommendedDefaultMd ?? null,
      });
      if (existing.status !== 'blocked') {
        // Stamped with the question id so the answer gate can tell a
        // question that blocked the issue from one asked while it was
        // already blocked. The helper clears the lease on exit from
        // in_progress; its question_block cause never withdraws this
        // freshly inserted question.
        await transitionIssue(tx, existing, {
          actor: { kind: null },
          cause: 'question_block',
          toStatus: 'blocked',
          at: now(),
          statusPayloadExtra: { questionId: inserted.id },
        });
      }
      return inserted;
    });
  }

  /**
   * Answer a run-bound (managed) question inside the shared answer core
   * (2D): the caller already holds the project and issue locks, so the
   * lock order continues order → run → question exactly like every
   * other managed writer (cancel/stop/supersede included) — a racing
   * human action serializes instead of interleaving. The question must
   * still be the originating attempt's open decision on the current
   * `waiting_answer` order at the current scope version; anything else
   * (withdrawn by cancellation or supersession, superseded scope) is
   * refused with no side effects, so stale answers can never resume
   * old work. On success the answer is recorded, the order returns to
   * `queued` with its consecutive-failure count reset (CONTRACT: a
   * human decision breaks the failure streak), the issue returns to
   * todo+agent and `contextVersion` advances — atomically, and never
   * launching an attempt directly: acquisition picks the work up.
   */
  async function answerRunBoundQuestion(
    tx: Executor,
    existing: IssueRow,
    candidate: IssueQuestion,
    answerMd: string,
    answeredByKind: AuthorKind,
  ): Promise<IssueQuestion> {
    const at = now();
    const runId = candidate.runId!;
    const [runPeek] = await tx
      .select({ orderId: agentRuns.orderId })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    if (!runPeek) {
      throw new ApiError(
        409,
        `Question ${candidate.id} on issue ${existing.key} has no originating attempt; it cannot be answered`,
      );
    }
    const [order] = await tx
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, runPeek.orderId))
      .for('update')
      .limit(1);
    if (!order) {
      throw new ApiError(
        409,
        `Question ${candidate.id} on issue ${existing.key} has no originating work order; it cannot be answered`,
      );
    }
    const [run] = await tx
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .for('update')
      .limit(1);
    if (!run) {
      throw new ApiError(
        409,
        `Question ${candidate.id} on issue ${existing.key} has no originating attempt; it cannot be answered`,
      );
    }
    if (
      run.issueId !== existing.id ||
      run.state !== 'waiting_answer' ||
      order.issueId !== existing.id ||
      order.state !== 'waiting_answer'
    ) {
      throw new ApiError(
        409,
        `Question ${candidate.id} on issue ${existing.key} is no longer the waiting decision (work order ${order.id} is ${order.state}, originating run ${run.id} is ${run.state}); it cannot be answered`,
      );
    }
    if (order.scopeVersion !== existing.scopeVersion) {
      throw new ApiError(
        409,
        `Question ${candidate.id} on issue ${existing.key} belongs to scope version ${order.scopeVersion}; current scope is ${existing.scopeVersion}, so this answer would resume stale work`,
      );
    }
    if (existing.status !== 'blocked') {
      throw new ApiError(
        409,
        `Issue ${existing.key} is ${existing.status}, not blocked awaiting an answer; question ${candidate.id} cannot be answered`,
      );
    }

    // Lock the question last (CONTRACT order) and re-verify it is still
    // the open row for this issue and originating run before recording.
    const [locked] = await tx
      .select()
      .from(issueQuestions)
      .where(
        and(
          eq(issueQuestions.id, candidate.id),
          eq(issueQuestions.issueId, existing.id),
          eq(issueQuestions.runId, run.id),
          eq(issueQuestions.status, 'open'),
        ),
      )
      .for('update')
      .limit(1);
    if (!locked) {
      throw new ApiError(404, `Issue ${existing.key} has no open question`);
    }
    const [answered] = await tx
      .update(issueQuestions)
      .set({ answerMd, answeredByKind, status: 'answered', answeredAt: at })
      .where(
        and(eq(issueQuestions.id, locked.id), eq(issueQuestions.status, 'open')),
      )
      .returning();
    if (!answered) {
      throw new ApiError(404, `Issue ${existing.key} has no open question`);
    }

    await tx
      .update(workOrders)
      .set({ state: 'queued', consecutiveFailures: 0, retryAt: null, holdReason: null })
      .where(eq(workOrders.id, order.id));
    await bumpContext(tx, existing.id);
    await transitionIssue(tx, existing, {
      actor: { kind: null },
      cause: 'question_answer',
      toStatus: 'todo',
      toAssigneeKind: 'agent',
      at,
      expectedStatus: 'blocked',
      statusPayloadExtra: {
        workOrderId: order.id,
        questionId: answered.id,
        runId: run.id,
        managedAnswer: true,
      },
    });
    await insertWorkEvent(tx, {
      issueId: existing.id,
      orderId: order.id,
      runId: run.id,
      questionId: answered.id,
      kind: 'question_answered',
      at,
      actorKind: answeredByKind,
      fromState: 'waiting_answer',
      toState: 'queued',
    });
    return answered;
  }

  /**
   * Shared answer core: conditional `open → answered` update (double
   * answers lose with 404) stamping `answeredAt`, then — only when this
   * question's ask moved the issue to `blocked` — the issue returns to
   * `todo` so a runner can claim it. A question asked while the issue
   * was already blocked does not flip it to todo; that recovery stays
   * an explicit human move. Ordinary comments never have this effect.
   * Run-bound questions take the managed branch above instead (2D);
   * legacy questions keep these semantics exactly.
   */
  async function answerOpenQuestion(
    issueId: number,
    questionId: number | null,
    answerMd: string,
    answeredByKind: AuthorKind,
  ): Promise<IssueQuestion> {
    return db.transaction(async (tx) => {
      // Lock order matches every other writer: project row first, then
      // issue, then question. The project lock is what serializes a
      // managed answer against cancel/stop/supersede on the same issue.
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1);
      if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);
      await lockProjectRow(tx, peek.projectId);
      const existing = await findIssueByIdLocked(tx, issueId);
      const conditions = [
        eq(issueQuestions.issueId, issueId),
        eq(issueQuestions.status, 'open'),
      ];
      if (questionId !== null) conditions.push(eq(issueQuestions.id, questionId));
      // Unlocked peek only discovers whether this is a run-bound
      // question; the managed branch re-reads and locks every row it
      // decides on, in CONTRACT order, before recording anything.
      const [candidatePeek] = await tx
        .select()
        .from(issueQuestions)
        .where(and(...conditions))
        .limit(1);
      if (candidatePeek !== undefined && candidatePeek.runId !== null) {
        return answerRunBoundQuestion(tx, existing, candidatePeek, answerMd, answeredByKind);
      }
      const [candidate] = await tx
        .select()
        .from(issueQuestions)
        .where(and(...conditions))
        .for('update')
        .limit(1);
      const [answered] = await tx
        .update(issueQuestions)
        .set({ answerMd, answeredByKind, status: 'answered', answeredAt: now() })
        .where(and(...conditions))
        .returning();
      if (!answered) {
        throw new ApiError(404, `Issue ${existing.key} has no open question`);
      }
      if (
        existing.status === 'blocked' &&
        candidate !== undefined &&
        (await askBlockedTheIssue(tx, issueId, candidate))
      ) {
        // The expected-status guard inside the helper keeps the legacy
        // predicate: only an issue still blocked actually reopens to
        // todo — a concurrent move is never reverted and no fictitious
        // blocked -> todo change is recorded.
        await transitionIssue(tx, existing, {
          actor: { kind: null },
          cause: 'question_answer',
          toStatus: 'todo',
          at: now(),
          expectedStatus: 'blocked',
        });
      }
      return answered;
    });
  }

  async function answerQuestion(key: string, input: AnswerQuestionInput): Promise<IssueQuestion> {
    const parsed = answerQuestionRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const existing = await findIssueByKey(db, key);
    return answerOpenQuestion(
      existing.id,
      null,
      parsed.data.answerMd,
      input.answeredByKind ?? 'user',
    );
  }

  async function answerQuestionById(
    issueId: number,
    questionId: number,
    input: AnswerQuestionInput,
  ): Promise<IssueQuestion> {
    const parsed = answerQuestionRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    return answerOpenQuestion(
      issueId,
      questionId,
      parsed.data.answerMd,
      input.answeredByKind ?? 'user',
    );
  }

  async function listQuestions(issueId: number): Promise<IssueQuestion[]> {
    await findIssueById(db, issueId);
    return loadQuestions(db, issueId);
  }

  async function deleteIssue(id: number): Promise<void> {
    // The parent_id self-FK cascades, so deleting a parent deletes its
    // sub-issues (and their comments/activities via their own cascades).
    // Managed guard (2B): deleting an issue (or a parent whose sub-issue
    // is affected) is refused while any current work order exists under
    // the project lock; ended orders still cascade away with the issue.
    await db.transaction(async (tx) => {
      const peek = await findIssueById(tx, id);
      await lockProjectRow(tx, peek.projectId);
      const existing = await findIssueByIdLocked(tx, id);
      // Deleting a predecessor (or canonical duplicate target) would
      // cascade its scheduling links away and silently erase
      // requirements that dependents still carry (5A). Refuse while
      // any affected dependent/duplicate is not terminal. The guard
      // set is this issue PLUS its sub-issues: deleting a container
      // cascades to subs, so a sub that is a predecessor/canonical
      // elsewhere must block the parent deletion exactly like a direct
      // endpoint would — checking only `id` would let the cascade
      // erase the requirement silently.
      const subRows = await tx
        .select({ id: issues.id })
        .from(issues)
        .where(eq(issues.parentId, id));
      const affectedIds = [id, ...subRows.map((s) => s.id)];
      const dependentRows = await tx
        .select({ key: issues.key, status: issues.status })
        .from(issueLinks)
        .innerJoin(issues, eq(issues.id, issueLinks.targetId))
        .where(
          and(inArray(issueLinks.sourceId, affectedIds), eq(issueLinks.kind, 'blocks')),
        );
      const unresolvedDependents = dependentRows.filter(
        (r) => r.status !== 'done' && r.status !== 'cancelled',
      );
      if (unresolvedDependents.length > 0) {
        throw new ApiError(
          409,
          `Issue ${existing.key} is a predecessor with unresolved incoming requirements for dependent issue(s) ${unresolvedDependents
            .map((r) => r.key)
            .join(', ')}; deleting it would silently erase those requirements`,
        );
      }
      const duplicateRows = await tx
        .select({ key: issues.key, status: issues.status })
        .from(issueLinks)
        .innerJoin(issues, eq(issues.id, issueLinks.sourceId))
        .where(
          and(inArray(issueLinks.targetId, affectedIds), eq(issueLinks.kind, 'duplicate_of')),
        );
      const unresolvedDuplicates = duplicateRows.filter(
        (r) => r.status !== 'done' && r.status !== 'cancelled',
      );
      if (unresolvedDuplicates.length > 0) {
        throw new ApiError(
          409,
          `Issue ${existing.key} is the canonical issue for unresolved duplicate(s) ${unresolvedDuplicates
            .map((r) => r.key)
            .join(', ')}; deleting it would silently erase those duplicate requirements`,
        );
      }
      if ((await loadExecutionMode(tx, existing.projectId)) !== 'legacy') {
        const [live] = await tx
          .select({ id: workOrders.id, issueId: workOrders.issueId })
          .from(workOrders)
          .where(
            and(
              sql`${workOrders.issueId} IN (${sql.join(affectedIds.map((x) => sql`${x}`), sql`, `)})`,
              sql`${workOrders.state} NOT IN ('accepted', 'superseded', 'cancelled')`,
            ),
          )
          .limit(1);
        if (live) {
          throw managedDenied(
            existing.key,
            `work order ${live.id} is current on an affected issue, so deletion is refused; cancel or supersede all current work first`,
          );
        }
      }
      // Deleting a sub-issue changes its surviving parent's sub-issue
      // list and every remaining sibling's sibling list (5B family
      // adjacency, review fix); bump before the cascade removes the row.
      // Link-neighbor survivors (gate I-2): every link row naming an
      // affected issue (including a deleted parent's sub-issues)
      // cascades away, removing a rendered dependency fact from the
      // surviving endpoint — bump each survivor exactly once in this
      // transaction, deduped against the family set above.
      const bumpedOnce = new Set<number>();
      const bumpOnce = async (survivorId: number): Promise<void> => {
        if (bumpedOnce.has(survivorId)) return;
        bumpedOnce.add(survivorId);
        await bumpContext(tx, survivorId);
      };
      if (existing.parentId !== null) {
        const siblingRows = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.parentId, existing.parentId),
              sql`${issues.id} <> ${id}`,
            ),
          );
        const familyIds = [existing.parentId, ...siblingRows.map((row) => row.id)].sort(
          (a, b) => a - b,
        );
        for (const familyId of familyIds) {
          await bumpOnce(familyId);
        }
      }
      const affectedSet = new Set(affectedIds);
      const neighborRows = await tx
        .select({ sourceId: issueLinks.sourceId, targetId: issueLinks.targetId })
        .from(issueLinks)
        .where(
          or(inArray(issueLinks.sourceId, affectedIds), inArray(issueLinks.targetId, affectedIds)),
        );
      const survivorIds = new Set<number>();
      for (const row of neighborRows) {
        if (!affectedSet.has(row.sourceId)) survivorIds.add(row.sourceId);
        if (!affectedSet.has(row.targetId)) survivorIds.add(row.targetId);
      }
      for (const survivorId of [...survivorIds].sort((a, b) => a - b)) {
        await bumpOnce(survivorId);
      }
      await tx.delete(issues).where(eq(issues.id, id));
    });
  }

  return {
    createIssue,
    listIssues,
    getIssueByKey,
    getIssueContext,
    updateIssue,
    setIssueRepositories,
    addComment,
    claimIssue,
    heartbeatIssue,
    completeIssue,
    askQuestion,
    answerQuestion,
    answerQuestionById,
    listQuestions,
    deleteIssue,
  };
}
