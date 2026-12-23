import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agentRuns, agents, apiTokens, reviewRequests } from '../db/schema.js';
import type { WaitingReason } from '../../shared/contracts.js';
import { agentMatchesOrder, isReviewImplementer, type AgentRow } from './workQueue.js';

/**
 * Every MCP request refreshes the token's last use: an idle runner claims
 * or long-polls within a minute, a busy one heartbeats, and a paused one
 * checks in every five minutes. Silence this long means it is not running.
 */
export const RUNNER_OFFLINE_AFTER_MS = 15 * 60_000;

export interface WaitingAgentFacts {
  agent: AgentRow;
  lastUsedAt: Date | null;
  tokenRevoked: boolean;
  /** Runs holding a live lease. */
  running: number;
}

export interface WaitingFacts {
  now: Date;
  projectId: number;
  projectPaused: boolean;
  scopeVersion: number;
  order: {
    kind: Parameters<typeof agentMatchesOrder>[2];
    state: string;
    snapshot: Parameters<typeof agentMatchesOrder>[1];
    scopeVersion: number;
    retryAt: Date | null;
  };
  unmetPredecessors: { key: string; status: string }[];
  duplicateOfKey: string | null;
  repositoryMissing: boolean;
  /** Set for a review order: who delivered the work under review. */
  review: Parameters<typeof isReviewImplementer>[0] | null;
  agents: WaitingAgentFacts[];
}

/**
 * Why a queued order has not started, or null when nothing the server
 * knows stands in the way. What only the owner can change comes first;
 * among agents, one that will free up soonest wins.
 */
export function waitingReason(facts: WaitingFacts): WaitingReason | null {
  const { order, now } = facts;
  if (facts.projectPaused) return { kind: 'project_paused' };
  if (facts.unmetPredecessors.length > 0) {
    return {
      kind: 'prerequisites',
      issues: facts.unmetPredecessors.map(({ key, status }) => ({ key, status })),
    };
  }
  if (facts.duplicateOfKey !== null) return { kind: 'duplicate', key: facts.duplicateOfKey };
  if (order.scopeVersion !== facts.scopeVersion) return { kind: 'scope_changed' };
  if (facts.repositoryMissing) return { kind: 'missing_repository' };
  if (order.state === 'retry_wait' && order.retryAt !== null && order.retryAt > now) {
    return { kind: 'retry_wait', until: order.retryAt.toISOString() };
  }

  const matching = facts.agents.filter(
    ({ agent, tokenRevoked }) =>
      agent.enabled &&
      !tokenRevoked &&
      agent.allowedProjectIds.includes(facts.projectId) &&
      agentMatchesOrder(agent, order.snapshot, order.kind),
  );
  const { review } = facts;
  const eligible =
    review === null
      ? matching
      : matching.filter(({ agent }) => !isReviewImplementer(review, agent));
  if (eligible.length === 0) return { kind: matching.length > 0 ? 'no_reviewer' : 'no_agent' };

  let busy = false;
  let paused: { cause: NonNullable<AgentRow['pauseReason']>; until: Date } | null = null;
  for (const { agent, lastUsedAt, running } of eligible) {
    const { pauseReason: cause, pausedUntil: until } = agent;
    // A reported pause explains silence, so it is checked before offline.
    if (cause !== null && until !== null && until > now) {
      if (paused === null || until < paused.until) paused = { cause, until };
    } else if (running >= agent.capacity) {
      busy = true;
    } else if (
      lastUsedAt !== null &&
      now.getTime() - lastUsedAt.getTime() <= RUNNER_OFFLINE_AFTER_MS
    ) {
      return null;
    }
  }
  if (busy) return { kind: 'busy' };
  if (paused !== null) {
    return { kind: 'paused', cause: paused.cause, until: paused.until.toISOString() };
  }
  return { kind: 'offline' };
}

/** One read per table, whatever the number of orders on the page. */
export async function loadWaitingContext(
  db: Pick<Db, 'select'>,
  reviewOrderIds: number[],
  now: Date,
) {
  const agentRows = await db
    .select({ agent: agents, lastUsedAt: apiTokens.lastUsedAt, revokedAt: apiTokens.revokedAt })
    .from(agents)
    .innerJoin(apiTokens, eq(agents.tokenId, apiTokens.id));
  const runningRows = await db
    .select({ agentId: agentRuns.agentId, value: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(and(eq(agentRuns.state, 'running'), sql`${agentRuns.expiresAt} > ${now}`))
    .groupBy(agentRuns.agentId);
  const running = new Map(runningRows.map((row) => [row.agentId, row.value]));
  const reviewRows =
    reviewOrderIds.length > 0
      ? await db
          .select({
            reviewOrderId: reviewRequests.reviewOrderId,
            implementerAgentId: reviewRequests.implementerAgentId,
            implementerTokenId: reviewRequests.implementerTokenId,
          })
          .from(reviewRequests)
          .where(inArray(reviewRequests.reviewOrderId, reviewOrderIds))
      : [];
  return {
    agents: agentRows.map((row) => ({
      agent: row.agent,
      lastUsedAt: row.lastUsedAt,
      tokenRevoked: row.revokedAt !== null,
      running: running.get(row.agent.id) ?? 0,
    })),
    reviewByOrder: new Map(reviewRows.map((row) => [row.reviewOrderId, row])),
  };
}
