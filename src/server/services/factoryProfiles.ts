import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { projectFactoryProfiles, projects, skillPacks } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  upsertProjectFactoryProfileRequestSchema,
  type UpsertProjectFactoryProfileRequest,
} from '../../shared/contracts.js';

export type FactoryProfileRow = typeof projectFactoryProfiles.$inferSelect;

export interface FactoryProfilesService {
  get(projectId: number): Promise<FactoryProfileRow>;
  upsert(projectId: number, input: UpsertProjectFactoryProfileRequest): Promise<FactoryProfileRow>;
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

const DEFAULT_CYCLE_CAP = 5;

/**
 * Per-project factory workspace settings. `upsert` binds a skill pack
 * pin, per-role skill ids, and stored-but-unimplemented QA/auto-merge
 * fields. A pin SHA that does not match the pack is refused unless the
 * request also updates the pack pin. Unknown projects are 404; unknown
 * skill packs are 422 like other foreign references.
 */
export function createFactoryProfilesService(db: Db): FactoryProfilesService {
  async function get(projectId: number): Promise<FactoryProfileRow> {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new ApiError(404, `Project ${projectId} not found`);
    const [row] = await db
      .select()
      .from(projectFactoryProfiles)
      .where(eq(projectFactoryProfiles.projectId, projectId))
      .limit(1);
    if (!row) throw new ApiError(404, `Factory profile for project ${projectId} not found`);
    return row;
  }

  async function upsert(
    projectId: number,
    input: UpsertProjectFactoryProfileRequest,
  ): Promise<FactoryProfileRow> {
    const parsed = upsertProjectFactoryProfileRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;

    return db.transaction(async (tx) => {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!project) throw new ApiError(404, `Project ${projectId} not found`);

      const [existing] = await tx
        .select()
        .from(projectFactoryProfiles)
        .where(eq(projectFactoryProfiles.projectId, projectId))
        .limit(1);

      const skillPackId =
        data.skillPackId === undefined ? (existing?.skillPackId ?? null) : data.skillPackId;

      let skillPinSha: string | null;
      if (skillPackId === null) {
        skillPinSha = null;
      } else {
        const [pack] = await tx
          .select()
          .from(skillPacks)
          .where(eq(skillPacks.id, skillPackId))
          .limit(1);
        if (!pack) throw new ApiError(422, `Unknown skill pack id(s): ${skillPackId}`);

        if (data.skillPinSha === undefined) {
          const keepExistingPin =
            existing !== undefined && existing.skillPackId === skillPackId;
          skillPinSha = keepExistingPin ? existing.skillPinSha : pack.pinSha;
        } else {
          skillPinSha = data.skillPinSha;
        }

        if (
          data.updatePackPin === true &&
          (data.skillPinSha === undefined ||
            data.skillPinSha === null ||
            data.skillPinSha === pack.pinSha)
        ) {
          throw new ApiError(422, 'updatePackPin requires a new skill pin SHA');
        }
        if (skillPinSha === null) {
          throw new ApiError(422, 'Skill pin SHA is required when a skill pack is set');
        }
        if (skillPinSha !== pack.pinSha) {
          if (data.updatePackPin !== true) {
            throw new ApiError(
              422,
              `Skill pin SHA does not match the pack's current pin`,
            );
          }
          await tx
            .update(skillPacks)
            .set({ pinSha: skillPinSha })
            .where(eq(skillPacks.id, pack.id));
        }
      }

      const values = {
        projectId,
        skillPackId,
        skillPinSha,
        alwaysOnRulePath:
          data.alwaysOnRulePath === undefined
            ? (existing?.alwaysOnRulePath ?? null)
            : data.alwaysOnRulePath,
        roleSkillIds: data.roleSkillIds,
        defaultStartMode:
          data.defaultStartMode ?? existing?.defaultStartMode ?? 'autonomous',
        defaultModelPolicy:
          data.defaultModelPolicy === undefined
            ? (existing?.defaultModelPolicy ?? null)
            : data.defaultModelPolicy,
        refineModelPolicy:
          data.refineModelPolicy === undefined
            ? (existing?.refineModelPolicy ?? null)
            : data.refineModelPolicy,
        reviewModelPolicy:
          data.reviewModelPolicy === undefined
            ? (existing?.reviewModelPolicy ?? null)
            : data.reviewModelPolicy,
        cycleCap: data.cycleCap ?? existing?.cycleCap ?? DEFAULT_CYCLE_CAP,
        wallTimeCapMs:
          data.wallTimeCapMs === undefined
            ? (existing?.wallTimeCapMs ?? null)
            : data.wallTimeCapMs,
        requiresIndependentReview:
          data.requiresIndependentReview ??
          existing?.requiresIndependentReview ??
          true,
        autoMerge: data.autoMerge ?? existing?.autoMerge ?? true,
        qaProfile:
          data.qaProfile === undefined ? (existing?.qaProfile ?? null) : data.qaProfile,
      };

      if (existing) {
        const [updated] = await tx
          .update(projectFactoryProfiles)
          .set(values)
          .where(eq(projectFactoryProfiles.projectId, projectId))
          .returning();
        return updated!;
      }

      const [inserted] = await tx.insert(projectFactoryProfiles).values(values).returning();
      return inserted!;
    });
  }

  return { get, upsert };
}
