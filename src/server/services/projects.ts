import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  agentRuns,
  issueQuestions,
  issues,
  projectGuidance,
  projectRepositories,
  projects,
  repositories,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { utf8ByteLength, WORK_PROMPT_BUDGET_BYTES } from '../lib/contextBudget.js';
import { bumpQueueRevision, lockIssueRow, lockProjectRow } from './issueTransitions.js';
import { autoQueueProjectBacklogTx } from './autoQueue.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import {
  appendProjectGuidanceRequestSchema,
  createProjectRequestSchema,
  ownerKeySchema,
  updateProjectRequestSchema,
  type AppendProjectGuidanceRequest,
  type ExecutionMode,
  type OnPrMerged,
  type SetProjectExecutionModeRequest,
} from '../../shared/contracts.js';

export type { OnPrMerged };

export interface CreateProjectInput {
  name: string;
  slug: string;
  descriptionMd?: string;
  keyPrefix: string;
  onPrMerged?: OnPrMerged;
  defaultRepositoryIds?: number[];
}

export interface UpdateProjectPatch {
  name?: string;
  slug?: string;
  descriptionMd?: string;
  onPrMerged?: OnPrMerged;
  defaultRepositoryIds?: number[];
}

export type Project = typeof projects.$inferSelect & {
  defaultRepositoryIds: number[];
};

export type ProjectGuidance = typeof projectGuidance.$inferSelect;

/** Minimal executor surface for the guidance read helpers. */
type GuidanceExecutor = Pick<Db, 'select'>;

/**
 * Newest approved guidance revision for a project (5B), or null when
 * the project has none. Called under the project lock at approval and
 * revision time so the pinned snapshot revision is the one in force at
 * that instant; the builder later reads only the pinned snapshot copy.
 */
export async function loadLatestGuidance(
  executor: GuidanceExecutor,
  projectId: number,
): Promise<ProjectGuidance | null> {
  const [row] = await executor
    .select()
    .from(projectGuidance)
    .where(eq(projectGuidance.projectId, projectId))
    .orderBy(desc(projectGuidance.revision))
    .limit(1);
  return row ?? null;
}

function assertHumanOwner(ownerKey: string): void {
  const parsed = ownerKeySchema.safeParse(ownerKey);
  if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
  if (!parsed.data.startsWith('user:')) {
    throw new ApiError(403, 'Project guidance changes require a human user');
  }
}

export interface ProjectsService {
  createProject(input: CreateProjectInput): Promise<Project>;
  listProjects(): Promise<Project[]>;
  updateProject(id: number, patch: UpdateProjectPatch): Promise<Project>;
  /**
   * Owner-only execution-mode switch (4C activation). Receipted and
   * project-lock-first; see the implementation for the switch guards.
   */
  setExecutionMode(
    id: number,
    input: SetProjectExecutionModeRequest,
    ownerKey: string,
  ): Promise<Project>;
  /**
   * Append the next immutable guidance revision (5B). Owner-only
   * (session `user:<id>`), receipted by `requestId`; the revision is
   * assigned under the project lock as max+1, so concurrent appends
   * serialize into distinct revisions. Existing revisions are never
   * updated or deleted.
   */
  appendGuidance(
    projectId: number,
    ownerKey: string,
    requestId: string,
    bodyMd: string,
  ): Promise<ProjectGuidance>;
  /** All guidance revisions for a project, oldest first (owner-only). */
  listGuidance(projectId: number, ownerKey: string): Promise<ProjectGuidance[]>;
}

type ProjectRow = typeof projects.$inferSelect;

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function dedupe(ids: number[]): number[] {
  return [...new Set(ids)];
}

/**
 * Maps a raced PostgreSQL unique violation (`23505`) to a 409 whose message
 * names the conflicting value, e.g. `Key (key_prefix)=(IS) already exists.`.
 * Returns null for any other error.
 */
function uniqueViolationMessage(err: unknown): string | null {
  const pgErr = (err as { code?: unknown; detail?: unknown }) ?? {};
  const cause = (err as { cause?: { code?: unknown; detail?: unknown } })?.cause ?? {};
  const code = pgErr.code ?? cause.code;
  if (code !== '23505') return null;
  const detail = String(pgErr.detail ?? cause.detail ?? '');
  if (detail.includes('key_prefix')) {
    const value = /=\(([^)]*)\)/.exec(detail)?.[1] ?? '';
    return `Key prefix "${value}" is already in use`;
  }
  if (detail.includes('slug')) {
    const value = /=\(([^)]*)\)/.exec(detail)?.[1] ?? '';
    return `Slug "${value}" is already in use`;
  }
  return 'A project with the same key prefix or slug already exists';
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

async function withRepositoryIds(executor: Executor, row: ProjectRow): Promise<Project> {
  const links = await executor
    .select({ repositoryId: projectRepositories.repositoryId })
    .from(projectRepositories)
    .where(eq(projectRepositories.projectId, row.id))
    .orderBy(asc(projectRepositories.repositoryId));
  return { ...row, defaultRepositoryIds: links.map((l) => l.repositoryId) };
}

export function createProjectsService(db: Db): ProjectsService {
  async function createProject(input: CreateProjectInput): Promise<Project> {
    const parsed = createProjectRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const repositoryIds = dedupe(data.defaultRepositoryIds ?? []);

    let row: ProjectRow;
    try {
      row = await db.transaction(async (tx) => {
        await assertRepositoriesExist(tx, repositoryIds);

        const [byPrefix] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.keyPrefix, data.keyPrefix))
          .limit(1);
        if (byPrefix) {
          throw new ApiError(409, `Key prefix "${data.keyPrefix}" is already in use`);
        }

        const [bySlug] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.slug, data.slug))
          .limit(1);
        if (bySlug) {
          throw new ApiError(409, `Slug "${data.slug}" is already in use`);
        }

        const [inserted] = await tx
          .insert(projects)
          .values({
            name: data.name,
            slug: data.slug,
            descriptionMd: data.descriptionMd ?? '',
            keyPrefix: data.keyPrefix,
            onPrMerged: data.onPrMerged ?? 'review',
          })
          .returning();
        if (repositoryIds.length > 0) {
          await tx.insert(projectRepositories).values(
            repositoryIds.map((repositoryId) => ({ projectId: inserted.id, repositoryId })),
          );
        }
        return inserted;
      });
    } catch (err) {
      const conflict = uniqueViolationMessage(err);
      if (conflict) throw new ApiError(409, conflict);
      throw err;
    }

    return withRepositoryIds(db, row);
  }

  async function listProjects(): Promise<Project[]> {
    const rows = await db.select().from(projects).orderBy(asc(projects.id));
    if (rows.length === 0) return [];
    const links = await db
      .select({
        projectId: projectRepositories.projectId,
        repositoryId: projectRepositories.repositoryId,
      })
      .from(projectRepositories)
      .orderBy(asc(projectRepositories.repositoryId));
    const byProject = new Map<number, number[]>();
    for (const link of links) {
      const list = byProject.get(link.projectId) ?? [];
      list.push(link.repositoryId);
      byProject.set(link.projectId, list);
    }
    return rows.map((row) => ({ ...row, defaultRepositoryIds: byProject.get(row.id) ?? [] }));
  }

  async function updateProject(id: number, patch: UpdateProjectPatch): Promise<Project> {
    const parsed = updateProjectRequestSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const repositoryIds =
      data.defaultRepositoryIds === undefined ? undefined : dedupe(data.defaultRepositoryIds);

    let row: ProjectRow;
    try {
      row = await db.transaction(async (tx) => {
        // Lock the project row first (the shared hierarchy order): this
        // serializes project patches against managed lifecycle mutations
        // that already take this lock before any issue row (2B).
        const [existing] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, id))
          .for('update')
          .limit(1);
        if (!existing) throw new ApiError(404, `Project ${id} not found`);

        if (data.slug !== undefined && data.slug !== existing.slug) {
          const [bySlug] = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.slug, data.slug))
            .limit(1);
          if (bySlug) {
            throw new ApiError(409, `Slug "${data.slug}" is already in use`);
          }
        }

        if (repositoryIds !== undefined) {
          await assertRepositoriesExist(tx, repositoryIds);
        }

        // `keyPrefix` is deliberately never patched: it is immutable.
        const updates: Partial<ProjectRow> = {};
        if (data.name !== undefined) updates.name = data.name;
        if (data.slug !== undefined) updates.slug = data.slug;
        if (data.descriptionMd !== undefined) updates.descriptionMd = data.descriptionMd;
        if (data.onPrMerged !== undefined) updates.onPrMerged = data.onPrMerged;

        let updated = existing;
        if (Object.keys(updates).length > 0) {
          [updated] = await tx
            .update(projects)
            .set(updates)
            .where(eq(projects.id, id))
            .returning();
        }

        // An explicitly supplied list replaces the links (including `[]`,
        // which clears them); an omitted list leaves them untouched.
        if (repositoryIds !== undefined) {
          await tx
            .delete(projectRepositories)
            .where(eq(projectRepositories.projectId, id));
          if (repositoryIds.length > 0) {
            await tx.insert(projectRepositories).values(
              repositoryIds.map((repositoryId) => ({ projectId: id, repositoryId })),
            );
          }
        }

        return updated;
      });
    } catch (err) {
      const conflict = uniqueViolationMessage(err);
      if (conflict) throw new ApiError(409, conflict);
      throw err;
    }

    return withRepositoryIds(db, row);
  }

  /**
   * Execution-mode switch (4C). Guards, in order:
   * - Human owner only (`user:<id>` from the session); token owners are
   *   refused — a machine may never opt its own project into managed
   *   execution.
   * - Same-mode requests are idempotent no-ops.
   * - Managed/paused → legacy is always refused: there is no automatic
   *   return to legacy and no emergency downgrade (rollback is pause,
   *   drain/cancel, fix forward — see docs/deployment.md).
   * - Legacy → managed/paused requires explicit confirmation and an
   *   empty legacy queue: no `in_progress` issue, no unresolved
   *   `blocked` issue, no open question, no live legacy lease stamp,
   *   no queued agent-assigned work, no running run and no current
   *   work order may remain. The owner reconciles those by hand first;
   *   the switch never synthesizes ownership or strands a claim.
   * - Managed ↔ paused is always allowed (pause is the admission
   *   stop; resume re-enables it).
   * The mutation runs under the project lock with every issue row
   * locked in ascending id order, so the blocker re-read cannot race a
   * claim completing inside the switch transaction.
   */
  async function setExecutionMode(
    id: number,
    input: SetProjectExecutionModeRequest,
    ownerKey: string,
  ): Promise<Project> {
    const parsedOwner = ownerKeySchema.safeParse(ownerKey);
    if (!parsedOwner.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
    if (!parsedOwner.data.startsWith('user:')) {
      throw new ApiError(403, 'Execution-mode changes require a human user');
    }
    if (!Number.isInteger(id) || id < 1) {
      throw new ApiError(404, `Project ${id} not found`);
    }
    const target: ExecutionMode = input.mode;

    async function loadProjectByRef(
      executor: ReceiptExecutor,
      resultRef: string,
    ): Promise<Project> {
      const match = /^project:([1-9][0-9]*)$/.exec(resultRef);
      if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a project reference`);
      const [row] = await executor
        .select()
        .from(projects)
        .where(eq(projects.id, Number(match[1])))
        .limit(1);
      if (!row) throw new ApiError(409, 'Recorded project no longer exists');
      return withRepositoryIds(executor as Executor, row);
    }

    const outcome = await withReceipt(
      db,
      {
        ownerKey,
        operation: 'set_execution_mode',
        requestId: input.requestId,
        input: { projectId: id, mode: target, confirm: input.confirm },
      },
      async (tx) => {
        await lockProjectRow(tx, id);
        const [project] = await tx.select().from(projects).where(eq(projects.id, id)).limit(1);
        if (!project) throw new ApiError(404, `Project ${id} not found`);
        const current = project.executionMode as ExecutionMode;

        if (target === current) {
          return {
            resultRef: `project:${id}`,
            value: await withRepositoryIds(tx, project),
          };
        }
        if (target === 'legacy') {
          throw new ApiError(
            409,
            `Project ${project.keyPrefix} cannot return to legacy execution automatically; ` +
              'keep it managed or paused, drain or cancel active work, and fix forward',
          );
        }
        if (!input.confirm) {
          throw new ApiError(
            400,
            `Switching project ${project.keyPrefix} from ${current} to ${target} requires explicit confirmation`,
          );
        }

        if (current === 'legacy') {
          const idRows = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.projectId, id))
            .orderBy(asc(issues.id));
          const locked: (typeof issues.$inferSelect)[] = [];
          for (const row of idRows) {
            locked.push(await lockIssueRow(tx, row.id));
          }
          const blockers: string[] = [];
          for (const issue of locked) {
            if (issue.status === 'in_progress') {
              blockers.push(`${issue.key} is in_progress`);
            }
            if (issue.status === 'blocked') {
              blockers.push(`${issue.key} is blocked (unresolved blocked work)`);
            }
            if (issue.claimedAt !== null || issue.heartbeatAt !== null) {
              blockers.push(`${issue.key} carries a live legacy claim lease`);
            }
            if (
              issue.assigneeKind === 'agent' &&
              (issue.status === 'todo' || issue.status === 'backlog')
            ) {
              blockers.push(`${issue.key} is queued agent work (${issue.status} + agent)`);
            }
          }
          const openQuestions = await tx
            .select({ key: issues.key })
            .from(issueQuestions)
            .innerJoin(issues, eq(issueQuestions.issueId, issues.id))
            .where(
              and(eq(issues.projectId, id), eq(issueQuestions.status, 'open')),
            );
          for (const row of openQuestions) {
            blockers.push(`${row.key} has an open question`);
          }
          const [liveOrder] = await tx
            .select({ id: workOrders.id })
            .from(workOrders)
            .innerJoin(issues, eq(workOrders.issueId, issues.id))
            .where(
              and(
                eq(issues.projectId, id),
                inArray(workOrders.state, [
                  'queued',
                  'running',
                  'waiting_answer',
                  'retry_wait',
                  'held',
                  'submitted',
                ]),
              ),
            )
            .limit(1);
          if (liveOrder) {
            blockers.push(`work order ${liveOrder.id} is still current`);
          }
          const [liveRun] = await tx
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .innerJoin(issues, eq(agentRuns.issueId, issues.id))
            .where(and(eq(issues.projectId, id), eq(agentRuns.state, 'running')))
            .limit(1);
          if (liveRun) {
            blockers.push(`run ${liveRun.id} is still running`);
          }
          if (blockers.length > 0) {
            throw new ApiError(
              409,
              `Cannot switch project ${project.keyPrefix} to ${target}: the legacy queue is not empty ` +
                `(${blockers.length} blocker${blockers.length === 1 ? '' : 's'}: ${blockers.join('; ')}). ` +
                'Stop legacy polling, then drain, cancel, reassign or complete those issues by hand first',
            );
          }
        }

        const [updated] = await tx
          .update(projects)
          .set({ executionMode: target })
          .where(eq(projects.id, id))
          .returning();
        // Wake hint (7D): entering/leaving managed admission changes
        // which projects are visible to waiters, so the revision
        // advances in the switch transaction (a switch to paused
        // bumps too — waiters re-check and find admission closed).
        await bumpQueueRevision(tx, id);
        if (current === 'paused' && target === 'managed') {
          await autoQueueProjectBacklogTx(tx, id);
        }
        return {
          resultRef: `project:${id}`,
          value: await withRepositoryIds(tx, updated),
        };
      },
      loadProjectByRef,
    );
    return outcome.value;
  }

  async function appendGuidance(
    projectId: number,
    ownerKey: string,
    requestId: string,
    bodyMd: string,
  ): Promise<ProjectGuidance> {
    assertHumanOwner(ownerKey);
    const parsed = appendProjectGuidanceRequestSchema.safeParse({ requestId, bodyMd });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data: AppendProjectGuidanceRequest = parsed.data;
    const bodyBytes = utf8ByteLength(data.bodyMd);
    if (bodyBytes > WORK_PROMPT_BUDGET_BYTES) {
      throw new ApiError(
        400,
        `Project guidance bodyMd is ${bodyBytes} bytes, exceeding the 24 KiB (${WORK_PROMPT_BUDGET_BYTES} bytes) context budget on its own; shorten the guidance so an approved scope can carry it`,
      );
    }

    async function loadGuidanceByRef(
      executor: ReceiptExecutor,
      resultRef: string,
    ): Promise<ProjectGuidance> {
      const match = /^project_guidance:([1-9][0-9]*)$/.exec(resultRef);
      if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a guidance reference`);
      const [row] = await executor
        .select()
        .from(projectGuidance)
        .where(eq(projectGuidance.id, Number(match[1])))
        .limit(1);
      if (!row) throw new ApiError(409, 'Recorded guidance revision no longer exists');
      return row;
    }

    const outcome = await withReceipt<ProjectGuidance>(
      db,
      {
        ownerKey,
        operation: 'append_project_guidance',
        requestId: data.requestId,
        input: { projectId, bodyMd: data.bodyMd },
      },
      async (tx) => {
        await lockProjectRow(tx, projectId);
        const [latest] = await tx
          .select({ revision: projectGuidance.revision })
          .from(projectGuidance)
          .where(eq(projectGuidance.projectId, projectId))
          .orderBy(desc(projectGuidance.revision))
          .limit(1);
        const [inserted] = await tx
          .insert(projectGuidance)
          .values({
            projectId,
            revision: (latest?.revision ?? 0) + 1,
            bodyMd: data.bodyMd,
          })
          .returning();
        return { resultRef: `project_guidance:${inserted.id}`, value: inserted };
      },
      loadGuidanceByRef,
    );
    return outcome.value;
  }

  async function listGuidance(projectId: number, ownerKey: string): Promise<ProjectGuidance[]> {
    assertHumanOwner(ownerKey);
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new ApiError(404, `Project ${projectId} not found`);
    return db
      .select()
      .from(projectGuidance)
      .where(eq(projectGuidance.projectId, projectId))
      .orderBy(asc(projectGuidance.revision));
  }

  return { createProject, listProjects, updateProject, setExecutionMode, appendGuidance, listGuidance };
}
