import { asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { projectRepositories, projects, repositories } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  createProjectRequestSchema,
  updateProjectRequestSchema,
  type OnPrMerged,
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

export interface ProjectsService {
  createProject(input: CreateProjectInput): Promise<Project>;
  listProjects(): Promise<Project[]>;
  updateProject(id: number, patch: UpdateProjectPatch): Promise<Project>;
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

  return { createProject, listProjects, updateProject };
}
