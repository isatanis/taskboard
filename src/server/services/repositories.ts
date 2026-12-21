import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { issueRepositories, issues, projects, repositories, workOrders } from '../db/schema.js';
import { ApiError, firstIssueMessage } from '../lib/errors.js';
import { lockProjectRows, type TransitionExecutor } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import {
  createRepositoryRequestSchema,
  updateRepositoryRequestSchema,
} from '../../shared/contracts.js';

export async function assertRepositoriesExist(
  executor: TransitionExecutor,
  ids: number[],
): Promise<void> {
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

export interface CreateRepositoryInput {
  name: string;
  slug: string;
  gitUrl?: string | null;
  folderHint?: string | null;
  defaultBranch?: string;
  descriptionMd?: string;
  githubRepoId?: number | null;
  githubFullName?: string | null;
  githubInstallationId?: number | null;
}

export interface UpdateRepositoryPatch {
  name?: string;
  slug?: string;
  gitUrl?: string | null;
  folderHint?: string | null;
  defaultBranch?: string;
  descriptionMd?: string;
  githubRepoId?: number | null;
  githubFullName?: string | null;
  githubInstallationId?: number | null;
}

export type Repository = typeof repositories.$inferSelect;

export interface RepositoriesService {
  createRepository(input: CreateRepositoryInput): Promise<Repository>;
  listRepositories(): Promise<Repository[]>;
  updateRepository(id: number, patch: UpdateRepositoryPatch): Promise<Repository>;
}

type RepositoryRow = typeof repositories.$inferSelect;

/**
 * Maps a raced PostgreSQL unique violation (`23505`) to a 409 whose message
 * names the conflicting value. Covers both `slug` and `github_repo_id`,
 * which are UNIQUE at the DB level. Returns null for any other error.
 */
function uniqueViolationMessage(err: unknown): string | null {
  const pgErr = (err as { code?: unknown; detail?: unknown }) ?? {};
  const cause = (err as { cause?: { code?: unknown; detail?: unknown } })?.cause ?? {};
  const code = pgErr.code ?? cause.code;
  if (code !== '23505') return null;
  const detail = String(pgErr.detail ?? cause.detail ?? '');
  if (detail.includes('github_repo_id')) {
    const value = /=\(([^)]*)\)/.exec(detail)?.[1] ?? '';
    return `GitHub repository id "${value}" is already in use`;
  }
  if (detail.includes('slug')) {
    const value = /=\(([^)]*)\)/.exec(detail)?.[1] ?? '';
    return `Slug "${value}" is already in use`;
  }
  return 'A repository with the same slug or GitHub repository id already exists';
}

export function createRepositoriesService(db: Db): RepositoriesService {
  async function createRepository(input: CreateRepositoryInput): Promise<Repository> {
    const parsed = createRepositoryRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;

    let row: RepositoryRow;
    try {
      row = await db.transaction(async (tx) => {
        const [bySlug] = await tx
          .select({ id: repositories.id })
          .from(repositories)
          .where(eq(repositories.slug, data.slug))
          .limit(1);
        if (bySlug) {
          throw new ApiError(409, `Slug "${data.slug}" is already in use`);
        }

        if (data.githubRepoId !== undefined && data.githubRepoId !== null) {
          const [byGithubRepoId] = await tx
            .select({ id: repositories.id })
            .from(repositories)
            .where(eq(repositories.githubRepoId, data.githubRepoId))
            .limit(1);
          if (byGithubRepoId) {
            throw new ApiError(
              409,
              `GitHub repository id "${data.githubRepoId}" is already in use`,
            );
          }
        }

        const [inserted] = await tx
          .insert(repositories)
          .values({
            name: data.name,
            slug: data.slug,
            gitUrl: data.gitUrl ?? null,
            folderHint: data.folderHint ?? null,
            defaultBranch: data.defaultBranch ?? 'main',
            descriptionMd: data.descriptionMd ?? '',
            githubRepoId: data.githubRepoId ?? null,
            githubFullName: data.githubFullName ?? null,
            githubInstallationId: data.githubInstallationId ?? null,
          })
          .returning();
        return inserted;
      });
    } catch (err) {
      const conflict = uniqueViolationMessage(err);
      if (conflict) throw new ApiError(409, conflict);
      throw err;
    }

    return row;
  }

  async function listRepositories(): Promise<Repository[]> {
    return db.select().from(repositories).orderBy(asc(repositories.id));
  }

  async function updateRepository(
    id: number,
    patch: UpdateRepositoryPatch,
  ): Promise<Repository> {
    const parsed = updateRepositoryRequestSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;

    let row: RepositoryRow;
    try {
      row = await db.transaction(async (tx) => {
        // Lock the repository row first: the rendered-facts comparison
        // below and the context bumps must observe one stable row.
        // FOR NO KEY UPDATE (5C-c) rather than FOR UPDATE: it still
        // serializes writers of this row, but does not conflict with
        // the FOR KEY SHARE an `issue_repositories` insert takes on
        // it, so a project-first writer holding its project lock can
        // finish its insert instead of deadlocking against us while
        // we queue for that same project lock below. Lock order from
        // here is project rows ascending, then issue rows via
        // `bumpContext`.
        const [existing] = await tx
          .select()
          .from(repositories)
          .where(eq(repositories.id, id))
          .for('no key update')
          .limit(1);
        if (!existing) throw new ApiError(404, `Repository ${id} not found`);

        if (data.slug !== undefined && data.slug !== existing.slug) {
          const [bySlug] = await tx
            .select({ id: repositories.id })
            .from(repositories)
            .where(eq(repositories.slug, data.slug))
            .limit(1);
          if (bySlug) {
            throw new ApiError(409, `Slug "${data.slug}" is already in use`);
          }
        }

        if (
          data.githubRepoId !== undefined &&
          data.githubRepoId !== null &&
          data.githubRepoId !== existing.githubRepoId
        ) {
          const [byGithubRepoId] = await tx
            .select({ id: repositories.id })
            .from(repositories)
            .where(eq(repositories.githubRepoId, data.githubRepoId))
            .limit(1);
          if (byGithubRepoId) {
            throw new ApiError(
              409,
              `GitHub repository id "${data.githubRepoId}" is already in use`,
            );
          }
        }

        // Only supplied fields are patched; `null` clears a nullable field,
        // while an omitted (`undefined`) field leaves the row untouched.
        const updates: Partial<RepositoryRow> = {};
        if (data.name !== undefined) updates.name = data.name;
        if (data.slug !== undefined) updates.slug = data.slug;
        if (data.gitUrl !== undefined) updates.gitUrl = data.gitUrl;
        if (data.folderHint !== undefined) updates.folderHint = data.folderHint;
        if (data.defaultBranch !== undefined) updates.defaultBranch = data.defaultBranch;
        if (data.descriptionMd !== undefined) updates.descriptionMd = data.descriptionMd;
        if (data.githubRepoId !== undefined) updates.githubRepoId = data.githubRepoId;
        if (data.githubFullName !== undefined) updates.githubFullName = data.githubFullName;
        if (data.githubInstallationId !== undefined) {
          updates.githubInstallationId = data.githubInstallationId;
        }

        let updated = existing;
        if (Object.keys(updates).length > 0) {
          [updated] = await tx
            .update(repositories)
            .set(updates)
            .where(eq(repositories.id, id))
            .returning();
        }

        // Context-version bump (review fix): the managed prompt renders
        // slug / folder_hint / default_branch for every repository in
        // the approved scope, so an actual change to one of those
        // fields advances `contextVersion` for every affected issue —
        // issues linked via `issue_repositories` plus issues whose
        // live order snapshot names this repository (the builder
        // renders from the snapshot, not the link table). Project-
        // default linkage alone renders nothing extra in the prompt
        // and is not bumped. Name/description/GitHub-id edits render
        // nowhere in managed context and do not bump. Legacy-family
        // issues are inert in the helper.
        //
        // Approve race (5C-c): every writer that can newly affect an
        // issue — approve, acquisition, setIssueRepositories, issue
        // creation — holds its project row lock (directly, or via the
        // counter update) until it commits. Locking EVERY project
        // ascending first and scanning the affected set only AFTER
        // those locks are held therefore sees every approval/link
        // committed before the locks, and any writer still queued on
        // its project lock reads this updated row only after we
        // commit: no order can slip between a scan and the bumps and
        // render stale facts under an unchanged version. (A scan
        // taken before the locks — even a preliminary one whose
        // project set drives the locking — misses exactly the
        // just-approved snapshot this closes.)
        const renderedChanged =
          (data.slug !== undefined && data.slug !== existing.slug) ||
          (data.folderHint !== undefined && data.folderHint !== existing.folderHint) ||
          (data.defaultBranch !== undefined && data.defaultBranch !== existing.defaultBranch);
        if (renderedChanged) {
          const allProjectIds = (
            await tx.select({ id: projects.id }).from(projects).orderBy(asc(projects.id))
          ).map((row) => row.id);
          await lockProjectRows(tx, allProjectIds);

          const affected = new Map<number, number>();
          const linkedRows = await tx
            .select({ issueId: issueRepositories.issueId, projectId: issues.projectId })
            .from(issueRepositories)
            .innerJoin(issues, eq(issues.id, issueRepositories.issueId))
            .where(eq(issueRepositories.repositoryId, id));
          for (const linked of linkedRows) affected.set(linked.issueId, linked.projectId);

          const snapshotIssueIds = new Set(
            (
              await tx
                .select({ issueId: workOrders.issueId, snapshot: workOrders.snapshot })
                .from(workOrders)
                .where(sql`${workOrders.state} NOT IN ('accepted', 'superseded', 'cancelled')`)
            )
              .filter((order) => (order.snapshot.allowedRepositoryIds ?? []).includes(id))
              .map((order) => order.issueId),
          );
          for (const issueId of snapshotIssueIds) {
            if (affected.has(issueId)) continue;
            const [issueRow] = await tx
              .select({ projectId: issues.projectId })
              .from(issues)
              .where(eq(issues.id, issueId))
              .limit(1);
            if (issueRow) affected.set(issueId, issueRow.projectId);
          }

          for (const issueId of [...affected.keys()].sort((a, b) => a - b)) {
            await bumpContext(tx, issueId);
          }
        }

        return updated;
      });
    } catch (err) {
      const conflict = uniqueViolationMessage(err);
      if (conflict) throw new ApiError(409, conflict);
      throw err;
    }

    return row;
  }

  return { createRepository, listRepositories, updateRepository };
}
