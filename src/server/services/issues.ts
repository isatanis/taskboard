import { and, asc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  comments,
  issuePullRequests,
  issueRepositories,
  issues,
  projects,
  pullRequests,
  repositories,
} from '../db/schema.js';
import type { GitHubAppClient } from '../github/client.js';
import { ApiError } from '../lib/errors.js';
import { buildInstructionBlock } from '../lib/instructions.js';
import {
  addCommentRequestSchema,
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

export interface IssuesServiceDeps {
  githubClient?: Pick<GitHubAppClient, 'getPullRequest'>;
}

export type Issue = typeof issues.$inferSelect;
export type Comment = typeof comments.$inferSelect;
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
  recentComments: Comment[];
  instruction: string;
}

export interface IssuesService {
  createIssue(input: CreateIssueInput): Promise<IssueDetail>;
  listIssues(filters: ListIssuesFilters): Promise<IssueListItem[]>;
  getIssueByKey(key: string): Promise<IssueDetail>;
  getIssueContext(key: string): Promise<IssueContext>;
  updateIssue(id: number, patch: UpdateIssuePatch): Promise<IssueDetail>;
  setIssueRepositories(issueId: number, repositoryIds: number[]): Promise<IssueDetail>;
  addComment(issueId: number, input: AddCommentInput): Promise<Comment>;
  claimIssue(key: string): Promise<IssueDetail>;
  completeIssue(key: string, input: CompleteIssueInput): Promise<IssueDetail>;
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

function escapeLike(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function createIssuesService(db: Db, deps?: IssuesServiceDeps): IssuesService {
  async function createIssue(input: CreateIssueInput): Promise<IssueDetail> {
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

      await insertActivity(tx, inserted.id, 'created', {});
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
      recentComments: allComments.slice(-10),
      instruction: buildInstructionBlock(detail.key),
    };
  }

  async function updateIssue(id: number, patch: UpdateIssuePatch): Promise<IssueDetail> {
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
      if (data.status !== undefined) updates.status = data.status;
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

  async function addComment(issueId: number, input: AddCommentInput): Promise<Comment> {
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

  async function claimIssue(key: string): Promise<IssueDetail> {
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
      // so a second/concurrent claim updates zero rows and fails with 409
      // instead of silently re-claiming (possibly terminal) work. A
      // read-then-update check would race between concurrent claims.
      const [updated] = await tx
        .update(issues)
        .set({ status: 'in_progress', assigneeKind: 'agent' })
        .where(
          and(
            eq(issues.id, existing.id),
            inArray(issues.status, ['backlog', 'todo']),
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
      });
      return updated;
    });

    return toDetail(db, row);
  }

  async function completeIssue(
    key: string,
    input: CompleteIssueInput,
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
          ) => Promise<unknown>;
        };
      };
      const prService = mod.createPullRequestsService(db, {
        githubClient: deps?.githubClient,
      });
      for (const url of urls) {
        await prService.linkPullRequestByUrl(normalized, { url });
      }
    }

    await addComment(existing.id, { authorKind: 'agent', bodyMd: parsed.data.summary });

    return getIssueByKey(normalized);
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
    completeIssue,
  };
}
