import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  comments,
  issuePullRequests,
  issueQuestions,
  issueRepositories,
  issues,
  projects,
  pullRequests,
  repositories,
} from '../db/schema.js';
import type { GitHubAppClient } from '../github/client.js';
import { agentTokenAttribution, type AgentTokenActor } from '../lib/attribution.js';
import { ApiError } from '../lib/errors.js';
import { buildInstructionBlock } from '../lib/instructions.js';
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
  type IssueStatus,
  type Priority,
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
}

export interface AddCommentInput {
  authorKind: AuthorKind;
  bodyMd: string;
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
}

export type IssueListItem = Issue & IssueRelations;

export type IssueDetail = IssueListItem & { timeline: TimelineItem[] };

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
): Promise<void> {
  await executor.insert(activities).values({ issueId, kind, payload });
}

async function loadRelations(executor: Executor, issueId: number): Promise<IssueRelations> {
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
  return {
    repositories: repoRows.map((r) => r.repository),
    pullRequests: prRows.map((r) => r.pullRequest),
  };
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
  return { ...row, ...(await loadRelations(executor, row.id)) };
}

async function toDetail(executor: Executor, row: IssueRow): Promise<IssueDetail> {
  return { ...(await withRelations(executor, row)), timeline: await loadTimeline(executor, row.id) };
}

async function findIssueById(executor: Executor, id: number): Promise<IssueRow> {
  const [row] = await executor.select().from(issues).where(eq(issues.id, id)).limit(1);
  if (!row) throw new ApiError(404, `Issue ${id} not found`);
  return row;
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

export function createIssuesService(db: Db, deps?: IssuesServiceDeps): IssuesService {
  const now = deps?.now ?? (() => new Date());

  async function createIssue(
    input: CreateIssueInput,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const parsed = createIssueRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const repositoryIds = dedupe(data.repositoryIds ?? []);

    const row = await db.transaction(async (tx) => {
      // Repositories are checked before the counter moves so a rejected
      // create never burns an issue number.
      await assertRepositoriesExist(tx, repositoryIds);

      const [project] = await tx
        .update(projects)
        .set({ issueCounter: sql`${projects.issueCounter} + 1` })
        .where(eq(projects.id, data.projectId))
        .returning();
      if (!project) throw new ApiError(404, `Project ${data.projectId} not found`);
      const key = `${project.keyPrefix}-${project.issueCounter}`;

      const [inserted] = await tx
        .insert(issues)
        .values({
          projectId: data.projectId,
          key,
          title: data.title,
          descriptionMd: data.descriptionMd ?? '',
          acceptanceCriteriaMd: data.acceptanceCriteriaMd ?? null,
          priority: data.priority ?? 'none',
          labels: data.labels ?? [],
          assigneeKind: data.assigneeKind ?? 'unassigned',
        })
        .returning();

      await insertActivity(tx, inserted.id, 'created', agentTokenAttribution(actor));
      if (repositoryIds.length > 0) {
        await tx
          .insert(issueRepositories)
          .values(repositoryIds.map((repositoryId) => ({ issueId: inserted.id, repositoryId })));
        await insertActivity(tx, inserted.id, 'repo_linked', { repositoryIds });
      }
      return inserted;
    });

    return toDetail(db, row);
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
      conditions.push(
        or(
          ilike(issues.title, pattern),
          ilike(issues.descriptionMd, pattern),
          sql`upper(${issues.key}) = ${search.toUpperCase()}`,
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
      instruction: buildInstructionBlock(detail.key),
    };
  }

  async function updateIssue(
    id: number,
    patch: UpdateIssuePatch,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const parsed = updateIssueRequestSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;

    const row = await db.transaction(async (tx) => {
      const existing = await findIssueById(tx, id);

      const updates: Partial<IssueRow> = {};
      if (data.title !== undefined) updates.title = data.title;
      if (data.descriptionMd !== undefined) updates.descriptionMd = data.descriptionMd;
      if (data.acceptanceCriteriaMd !== undefined) {
        updates.acceptanceCriteriaMd = data.acceptanceCriteriaMd;
      }
      if (data.status !== undefined) {
        updates.status = data.status;
        // Keep the claim lease in step with manual status moves: entering
        // in_progress stamps it (like claimIssue), leaving clears it.
        if (data.status === 'in_progress' && existing.status !== 'in_progress') {
          const stamp = now();
          updates.claimedAt = stamp;
          updates.heartbeatAt = stamp;
        } else if (data.status !== 'in_progress' && existing.status === 'in_progress') {
          updates.claimedAt = null;
          updates.heartbeatAt = null;
        }
      }
      if (data.priority !== undefined) updates.priority = data.priority;
      if (data.labels !== undefined) updates.labels = data.labels;
      if (data.assigneeKind !== undefined) updates.assigneeKind = data.assigneeKind;

      let updated = existing;
      if (Object.keys(updates).length > 0) {
        [updated] = await tx.update(issues).set(updates).where(eq(issues.id, id)).returning();
      }

      if (data.status !== undefined && data.status !== existing.status) {
        await insertActivity(tx, id, 'status_changed', {
          from: existing.status,
          to: data.status,
          ...agentTokenAttribution(actor),
        });
      }
      return updated;
    });

    return toDetail(db, row);
  }

  async function setIssueRepositories(
    issueId: number,
    repositoryIds: number[],
  ): Promise<IssueDetail> {
    const parsed = setIssueRepositoriesRequestSchema.safeParse({ repositoryIds });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const ids = dedupe(parsed.data.repositoryIds);

    const row = await db.transaction(async (tx) => {
      const existing = await findIssueById(tx, issueId);
      await assertRepositoriesExist(tx, ids);
      await tx.delete(issueRepositories).where(eq(issueRepositories.issueId, issueId));
      if (ids.length > 0) {
        await tx
          .insert(issueRepositories)
          .values(ids.map((repositoryId) => ({ issueId, repositoryId })));
      }
      await insertActivity(tx, issueId, 'repo_linked', { repositoryIds: ids });
      return existing;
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

    return db.transaction(async (tx) => {
      await findIssueById(tx, issueId);
      const [inserted] = await tx
        .insert(comments)
        .values({
          issueId,
          authorKind: parsed.data.authorKind ?? 'user',
          bodyMd: parsed.data.bodyMd,
        })
        .returning();
      return inserted;
    });
  }

  async function claimIssue(
    key: string,
    actor?: AgentTokenActor,
  ): Promise<IssueDetail> {
    const normalized = normalizeKey(key);
    const row = await db.transaction(async (tx) => {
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
      // The claim itself is the guard: only a backlog/todo row transitions,
      // or an in_progress row whose heartbeat went stale (lease reclaim),
      // so a second/concurrent claim updates zero rows and fails with 409
      // instead of silently re-claiming (possibly terminal) work. A
      // read-then-update check would race between concurrent claims.
      // Legacy in_progress rows have no heartbeat yet; their updated_at is
      // the last sign of life.
      const stamp = now();
      const staleBefore = new Date(stamp.getTime() - STALE_CLAIM_MS);
      const [updated] = await tx
        .update(issues)
        .set({
          status: 'in_progress',
          assigneeKind: 'agent',
          claimedAt: stamp,
          heartbeatAt: stamp,
        })
        .where(
          and(
            eq(issues.id, existing.id),
            or(
              inArray(issues.status, ['backlog', 'todo']),
              and(
                eq(issues.status, 'in_progress'),
                sql`coalesce(${issues.heartbeatAt}, ${issues.updatedAt}) < ${staleBefore}`,
              ),
            ),
          ),
        )
        .returning();
      if (!updated) {
        throw new ApiError(
          409,
          `Issue ${normalized} cannot be claimed from status ${existing.status}`,
        );
      }
      await insertActivity(tx, existing.id, 'status_changed', {
        from: existing.status,
        to: 'in_progress',
        ...(existing.status === 'in_progress' ? { reclaimed: true } : {}),
        ...agentTokenAttribution(actor),
      });
      return updated;
    });

    return toDetail(db, row);
  }

  async function heartbeatIssue(key: string): Promise<IssueDetail> {
    const normalized = normalizeKey(key);
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(issues)
        .set({ heartbeatAt: now() })
        .where(
          and(eq(issues.key, normalized), eq(issues.status, 'in_progress')),
        )
        .returning();
      if (updated) return updated;
      // Distinguish unknown key (404) from a claim that is not live (409).
      const existing = await findIssueByKey(tx, normalized);
      throw new ApiError(
        409,
        `Issue ${normalized} cannot be heartbeated from status ${existing.status}`,
      );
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
    const existing = await findIssueByKey(db, normalized);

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
            linkInput: { url: string; repositoryId?: number },
            actor?: AgentTokenActor,
          ) => Promise<unknown>;
        };
      };
      const prService = mod.createPullRequestsService(db, {
        githubClient: deps?.githubClient,
      });
      for (const url of urls) {
        await prService.linkPullRequestByUrl(normalized, { url }, actor);
      }
    }

    await addComment(
      existing.id,
      { authorKind: 'agent', bodyMd: parsed.data.summary },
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
      const existing = await findIssueByKeyLocked(tx, normalized);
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
      const [inserted] = await tx
        .insert(issueQuestions)
        .values({
          issueId: existing.id,
          authorKind: 'agent',
          questionMd: data.questionMd,
          options: data.options ?? [],
          recommendedDefaultMd: data.recommendedDefaultMd ?? null,
        })
        .returning();
      if (existing.status !== 'blocked') {
        await tx
          .update(issues)
          .set({ status: 'blocked', claimedAt: null, heartbeatAt: null })
          .where(eq(issues.id, existing.id))
          .returning();
        await insertActivity(tx, existing.id, 'status_changed', {
          from: existing.status,
          to: 'blocked',
        });
      }
      return inserted;
    });
  }

  /**
   * Shared answer core: conditional `open → answered` update (double
   * answers lose with 404), then a blocked issue returns to `todo` so a
   * runner can claim/resume it.
   */
  async function answerOpenQuestion(
    issueId: number,
    questionId: number | null,
    answerMd: string,
    answeredByKind: AuthorKind,
  ): Promise<IssueQuestion> {
    return db.transaction(async (tx) => {
      const existing = await findIssueById(tx, issueId);
      const conditions = [
        eq(issueQuestions.issueId, issueId),
        eq(issueQuestions.status, 'open'),
      ];
      if (questionId !== null) conditions.push(eq(issueQuestions.id, questionId));
      const [answered] = await tx
        .update(issueQuestions)
        .set({ answerMd, answeredByKind, status: 'answered' })
        .where(and(...conditions))
        .returning();
      if (!answered) {
        throw new ApiError(404, `Issue ${existing.key} has no open question`);
      }
      if (existing.status === 'blocked') {
        // Status predicate guards the transition: if a concurrent update
        // already moved the issue out of blocked, don't revert it to todo
        // or record a blocked -> todo change that never happened.
        const [reopened] = await tx
          .update(issues)
          .set({ status: 'todo', claimedAt: null, heartbeatAt: null })
          .where(and(eq(issues.id, existing.id), eq(issues.status, 'blocked')))
          .returning();
        if (reopened) {
          await insertActivity(tx, existing.id, 'status_changed', {
            from: 'blocked',
            to: 'todo',
          });
        }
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
  };
}
