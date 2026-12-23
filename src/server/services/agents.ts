import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agents, apiTokens, projects, repositories } from '../db/schema.js';
import { ApiError, firstIssueMessage } from '../lib/errors.js';
import { modelProfileCapabilityLabel } from '../lib/modelPolicy.js';
import {
  mcpReportRunnerPauseInputSchema,
  registerAgentRequestSchema,
  updateAgentRequestSchema,
  type ReportRunnerPauseRequest,
  type RegisterAgentRequest,
  type UpdateAgentRequest,
} from '../../shared/contracts.js';

export type Agent = typeof agents.$inferSelect;

/** An agent row plus its paired token's public metadata (never secrets). */
export type AgentWithToken = Agent & {
  tokenName: string | null;
  tokenRevoked: boolean;
};

/** Service-only registration input (validated against the shared schema). */
export type RegisterAgentInput = RegisterAgentRequest;

export interface AgentsService {
  registerAgent(input: RegisterAgentInput): Promise<Agent>;
  updateAgent(agentId: number, input: UpdateAgentRequest): Promise<Agent>;
  /** Registered profiles with paired-token metadata, in id order (4C). */
  listAgents(): Promise<AgentWithToken[]>;
  /** The agent is the one registered to `tokenId`; it cannot name another. */
  reportRunnerPause(tokenId: number, input: ReportRunnerPauseRequest): Promise<{ pausedUntil: Date }>;
}

/** A runner's own limits are far shorter; this bounds a wrong clock or a bug. */
export const MAX_RUNNER_PAUSE_MS = 7 * 24 * 60 * 60_000;

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

function dedupe<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/**
 * Agent registration (2B service; owner-facing pairing in 4C) and owner
 * updates (`updateAgent`). One agent per API token/profile: the token id
 * is unique, so a second registration for the same token conflicts (409)
 * rather than creating a shadow identity. Allowlist project/repository
 * references are deduped and must exist (422) — array columns cannot
 * carry FKs, so the service validates them here and acquisition
 * revalidates them in 2C. An empty allowlist is stored as-is and allows
 * nothing. No secret is duplicated: the row references the token by its
 * public id only. Profile changes bump `modelProfileRevision` and
 * recompute the derived `model-profile:<id>` label; live order snapshots
 * are not rewritten here.
 */
export function createAgentsService(
  db: Db,
  deps: { now?: () => Date } = {},
): AgentsService {
  const now = deps.now ?? (() => new Date());

  async function reportRunnerPause(
    tokenId: number,
    input: ReportRunnerPauseRequest,
  ): Promise<{ pausedUntil: Date }> {
    const parsed = mcpReportRunnerPauseInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    }
    const at = now().getTime();
    const until = Date.parse(parsed.data.until);
    if (until <= at) throw new ApiError(400, 'until must be in the future', 'INVALID_RESULT');
    const pausedUntil = new Date(Math.min(until, at + MAX_RUNNER_PAUSE_MS));
    const [updated] = await db
      .update(agents)
      .set({ pauseReason: parsed.data.reason, pausedUntil })
      .where(eq(agents.tokenId, tokenId))
      .returning({ id: agents.id });
    if (!updated) {
      throw new ApiError(404, 'No agent is registered to this token', 'NOT_ELIGIBLE');
    }
    return { pausedUntil };
  }

  async function registerAgent(input: RegisterAgentInput): Promise<Agent> {
    const parsed = registerAgentRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const allowedProjectIds = dedupe(data.allowedProjectIds ?? []);
    const allowedRepositoryIds = dedupe(data.allowedRepositoryIds ?? []);
    // A registered model profile (7A) also derives its exact identity
    // label into `capabilityLabels`, so label-based consumers see the
    // profile alongside operator-declared capabilities.
    const capabilityLabels = dedupe([
      ...(data.capabilityLabels ?? []),
      ...(data.modelProfile ? [modelProfileCapabilityLabel(data.modelProfile.profileId)] : []),
    ]);

    return db.transaction(async (tx) => {
      const [token] = await tx
        .select({ id: apiTokens.id, revokedAt: apiTokens.revokedAt })
        .from(apiTokens)
        .where(eq(apiTokens.id, data.tokenId))
        .limit(1);
      if (!token) throw new ApiError(422, `Unknown token id(s): ${data.tokenId}`);
      // Revocation recheck (4C carry-forward): a revoked credential can
      // never be paired with a new agent profile. Acquisition rechecks
      // the same fact on every claim, so revoking after registration
      // still fences the machine out.
      if (token.revokedAt !== null) {
        throw new ApiError(403, `Token ${data.tokenId} has been revoked; agent registration is refused`);
      }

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
            modelProfile: data.modelProfile ?? null,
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

  async function listAgents(): Promise<AgentWithToken[]> {
    const rows = await db
      .select({ agent: agents, tokenName: apiTokens.name, tokenRevokedAt: apiTokens.revokedAt })
      .from(agents)
      .leftJoin(apiTokens, eq(agents.tokenId, apiTokens.id))
      .orderBy(agents.id);
    return rows.map((row) => ({
      ...row.agent,
      tokenName: row.tokenName,
      tokenRevoked: row.tokenRevokedAt !== null,
    }));
  }

  async function updateAgent(agentId: number, raw: UpdateAgentRequest): Promise<Agent> {
    const parsed = updateAgentRequestSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(agents).where(eq(agents.id, agentId)).limit(1);
      if (!row) throw new ApiError(404, `Unknown agent ${agentId}`);

      const allowedProjectIds =
        data.allowedProjectIds === undefined ? row.allowedProjectIds : dedupe(data.allowedProjectIds);
      const allowedRepositoryIds =
        data.allowedRepositoryIds === undefined
          ? row.allowedRepositoryIds
          : dedupe(data.allowedRepositoryIds);
      if (data.allowedProjectIds !== undefined) {
        await assertRefsExist(tx, allowedProjectIds, projects.id, 'project');
      }
      if (data.allowedRepositoryIds !== undefined) {
        await assertRefsExist(tx, allowedRepositoryIds, repositories.id, 'repository');
      }

      const nextProfile = data.modelProfile === undefined ? row.modelProfile : data.modelProfile;
      const profileChanged =
        data.modelProfile !== undefined &&
        profileIdentity(data.modelProfile) !== profileIdentity(row.modelProfile);
      const capabilityLabels = nextCapabilityLabels(
        row.capabilityLabels,
        data.capabilityLabels,
        row.modelProfile,
        nextProfile,
      );

      const [updated] = await tx
        .update(agents)
        .set({
          displayName: data.displayName ?? row.displayName,
          enabled: data.enabled ?? row.enabled,
          factoryRole: data.factoryRole === undefined ? row.factoryRole : data.factoryRole,
          capacity: data.capacity ?? row.capacity,
          allowedProjectIds,
          allowedRepositoryIds,
          capabilityLabels,
          modelProfile: nextProfile,
          modelProfileRevision: profileChanged ? row.modelProfileRevision + 1 : row.modelProfileRevision,
          runnerLabel: data.runnerLabel === undefined ? row.runnerLabel : data.runnerLabel,
        })
        .where(eq(agents.id, agentId))
        .returning();
      if (!updated) throw new ApiError(404, `Unknown agent ${agentId}`);
      return updated;
    });
  }

  return { registerAgent, updateAgent, listAgents, reportRunnerPause };
}

/** Canonical identity so jsonb key order cannot bump the revision. */
function profileIdentity(profile: Agent['modelProfile']): string {
  if (profile === null || profile === undefined) return 'null';
  return JSON.stringify({
    profileId: profile.profileId,
    provider: profile.provider,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort ?? null,
    allowedKinds: [...profile.allowedKinds],
    pricingSupported: profile.pricingSupported ?? null,
  });
}

/**
 * Owner updates (and registration) derive `model-profile:<id>` into
 * capability labels. When the stored profile changes, drop the previous
 * profile label if present and add the new one; other labels stay.
 */
function nextCapabilityLabels(
  current: string[],
  requested: string[] | undefined,
  previousProfile: Agent['modelProfile'],
  nextProfile: Agent['modelProfile'],
): string[] {
  const labels = dedupe(requested ?? current);
  const prevLabel = previousProfile
    ? modelProfileCapabilityLabel(previousProfile.profileId)
    : null;
  const nextLabel = nextProfile ? modelProfileCapabilityLabel(nextProfile.profileId) : null;
  const withoutPrev =
    prevLabel && prevLabel !== nextLabel ? labels.filter((label) => label !== prevLabel) : labels;
  if (nextLabel && !withoutPrev.includes(nextLabel)) {
    return [...withoutPrev, nextLabel];
  }
  return withoutPrev;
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
