import type { Db } from '../db/client.js';
import { skillPacks } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  registerSkillPackRequestSchema,
  type RegisterSkillPackRequest,
} from '../../shared/contracts.js';

export type SkillPackRow = typeof skillPacks.$inferSelect;

export interface SkillPacksService {
  register(input: RegisterSkillPackRequest): Promise<SkillPackRow>;
  list(): Promise<SkillPackRow[]>;
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

/**
 * Skill pack registration: a named git URL plus a pinned SHA. The pin
 * is 40 lowercase hex characters; the URL must be `https://` or `git@`.
 * Packs are owner-managed (session routes); listing is id order.
 */
export function createSkillPacksService(db: Db): SkillPacksService {
  async function register(input: RegisterSkillPackRequest): Promise<SkillPackRow> {
    const parsed = registerSkillPackRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const [row] = await db.insert(skillPacks).values(parsed.data).returning();
    return row!;
  }

  async function list(): Promise<SkillPackRow[]> {
    return db.select().from(skillPacks).orderBy(skillPacks.id);
  }

  return { register, list };
}
