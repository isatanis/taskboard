import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agents, apiTokens, projects, repositories } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  registerAgentRequestSchema,
  type RegisterAgentRequest,
} from '../../shared/contracts.js';

export type Agent = typeof agents.$inferSelect;

/** Service-only registration input (validated against the shared schema). */
export type RegisterAgentInput = RegisterAgentRequest;

export interface AgentsService {
  registerAgent(input: RegisterAgentInput): Promise<Agent>;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function dedupe<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/**
 * Agent registration (2B, service-level only; public activation is 4C).
 * One agent per API token/profile: the token id is unique, so a second
 * registration for the same token conflicts (409) rather than creating a
 * shadow identity. Allowlist project/repository references are deduped
 * and must exist (422) — array columns cannot carry FKs, so the service
 * validates them here and acquisition revalidates them in 2C. An empty
 * allowlist is stored as-is and allows nothing. No secret is duplicated:
 * the row references the token by its public id only.
 */
export function createAgentsService(db: Db): AgentsService {
  async function registerAgent(input: RegisterAgentInput): Promise<Agent> {
    const parsed = registerAgentRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const allowedProjectIds = dedupe(data.allowedProjectIds ?? []);
    const allowedRepositoryIds = dedupe(data.allowedRepositoryIds ?? []);
    const capabilityLabels = dedupe(data.capabilityLabels ?? []);

    return db.transaction(async (tx) => {
      const [token] = await tx
        .select({ id: apiTokens.id })
        .from(apiTokens)
        .where(eq(apiTokens.id, data.tokenId))
        .limit(1);
      if (!token) throw new ApiError(422, `Unknown token id(s): ${data.tokenId}`);

      const [existing] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.tokenId, data.tokenId))
        .limit(1);
      if (existing) {
        throw new ApiError(409, `An agent is already registered for token ${data.tokenId}`);
      }

      await assertRefsExist(tx, allowedProjectIds, projects.id, 'project');
      await assertRefsExist(tx, allowedRepositoryIds, repositories.id, 'repository');

      try {
        const [row] = await tx
          .insert(agents)
          .values({
            tokenId: data.tokenId,
            displayName: data.displayName,
            enabled: data.enabled ?? true,
            kind: data.kind,
            capacity: data.capacity ?? 1,
            allowedProjectIds,
            allowedRepositoryIds,
            capabilityLabels,
            runnerLabel: data.runnerLabel ?? null,
          })
          .returning();
        return row;
      } catch (err) {
        const code = (err as { code?: unknown; cause?: { code?: unknown } })?.code
          ?? (err as { cause?: { code?: unknown } })?.cause?.code;
        if (code === '23505') {
          throw new ApiError(409, `An agent is already registered for token ${data.tokenId}`);
        }
        throw err;
      }
    });
  }

  return { registerAgent };
}

async function assertRefsExist(
  executor: Executor,
  ids: number[],
  column: typeof projects.id | typeof repositories.id,
  label: string,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await executor
    .select({ id: column })
    .from(label === 'project' ? projects : repositories)
    .where(inArray(column, ids));
  const found = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new ApiError(422, `Unknown ${label} id(s): ${missing.join(', ')}`);
  }
}
