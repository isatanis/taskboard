import { and, eq, inArray, isNotNull, isNull, lt, lte, notInArray, sql } from 'drizzle-orm';
import type { WorkOverviewAttentionKind, WorkOverviewItem } from '../../shared/contracts.js';
import type { Db } from '../db/client.js';
import { agentRuns, agents, apiTokens, pushEvents, workOrders } from '../db/schema.js';
import type { PushMessage } from './push.js';
import { createWorkOverviewService } from './workOverview.js';
import { RUNNER_OFFLINE_AFTER_MS } from './waitingReasons.js';
import { agentMatchesOrder } from './workQueue.js';

const MINUTE_MS = 60_000;
/** How long a problem must persist, so self-healing states stay quiet. */
const ATTENTION_DELAY_MS = 2 * MINUTE_MS;
const EXPIRED_RUN_DELAY_MS = 10 * MINUTE_MS;
export { RUNNER_OFFLINE_AFTER_MS };

// Null: the state resolves itself or is only informational.
const HEADLINES: Record<WorkOverviewAttentionKind, string | null> = {
  open_question: 'needs an answer',
  held: 'is on hold',
  failed_evidence: 'delivery needs revision',
  owner_review: 'is ready for your review',
  scope_changed: 'scope changed',
  missing_repository: 'has a missing repository',
  model_profile_unavailable: 'is waiting for a matching agent',
  missing_factory_profile: 'needs project setup',
  context_budget_hold: 'context is too large',
  expired_run: 'run expired',
  dependency_waiting: null,
  duplicate_of: null,
  retry_cooldown: null,
};

export interface PushCandidate {
  key: string;
  delayMs: number;
  message: PushMessage;
}

export interface PushCandidates {
  candidates: PushCandidate[];
  /**
   * Episodes that are still open although there is nothing to announce right
   * now: an offline runner whose waiting work has gone for the moment.
   */
  openKeys: string[];
}

type Executor = Parameters<Parameters<Db['transaction']>[0]>[0];

function clip(text: string, max = 180): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/** Which question, run or delivery this is, so a new one is a new episode. */
function episodeSubject(item: WorkOverviewItem): string {
  if (item.attentionKind === 'open_question') return `q${String(item.question?.id)}`;
  if (item.attentionKind === 'expired_run') return `r${String(item.run?.id)}`;
  if (item.delivery !== null) return `d${String(item.delivery.id)}`;
  return `o${String(item.order?.id)}`;
}

function attentionCandidates(items: WorkOverviewItem[]): PushCandidate[] {
  return items.flatMap((item) => {
    const kind = item.attentionKind;
    if (item.section !== 'needsAttention' || kind === null) return [];
    const headline = HEADLINES[kind];
    if (headline === null) return [];
    return [
      {
        key: `attention:${kind}:${String(item.issueId)}:${episodeSubject(item)}`,
        delayMs: kind === 'expired_run' ? EXPIRED_RUN_DELAY_MS : ATTENTION_DELAY_MS,
        message: {
          title: `${item.issueKey} ${headline}`,
          body: clip(item.title),
          path: `/issues/${item.issueKey}`,
          tag: `issue:${item.issueKey}`,
        },
      },
    ];
  });
}

/**
 * Agents are judged by their token's last use: every MCP request refreshes it,
 * whereas `agents.last_seen_at` only moves when a run is acquired.
 */
async function offlineCandidates(
  db: Db,
  items: WorkOverviewItem[],
  now: Date,
): Promise<PushCandidates> {
  const stale = await db
    .select({ agent: agents, lastUsedAt: apiTokens.lastUsedAt })
    .from(agents)
    .innerJoin(apiTokens, eq(agents.tokenId, apiTokens.id))
    .where(
      and(
        eq(agents.enabled, true),
        isNull(apiTokens.revokedAt),
        isNotNull(apiTokens.lastUsedAt),
        lt(apiTokens.lastUsedAt, new Date(now.getTime() - RUNNER_OFFLINE_AFTER_MS)),
      ),
    );
  const result: PushCandidates = { candidates: [], openKeys: [] };
  if (stale.length === 0) return result;

  const ready = items.filter((item) => item.section === 'ready' && item.order !== null);
  const orderRows =
    ready.length > 0
      ? await db
          .select()
          .from(workOrders)
          .where(
            inArray(
              workOrders.id,
              ready.map((item) => item.order!.id),
            ),
          )
      : [];
  const orderById = new Map(orderRows.map((order) => [order.id, order]));
  const running = await db
    .select({ agentId: agentRuns.agentId })
    .from(agentRuns)
    .where(eq(agentRuns.state, 'running'));
  const busy = new Set(running.map((run) => run.agentId));

  for (const { agent, lastUsedAt } of stale) {
    const key = `offline:${String(agent.id)}:${String(lastUsedAt!.getTime())}`;
    const hasWork =
      busy.has(agent.id) ||
      ready.some((item) => {
        const order = orderById.get(item.order!.id);
        return (
          order !== undefined &&
          agent.allowedProjectIds.includes(item.projectId) &&
          agentMatchesOrder(agent, order.snapshot, order.kind)
        );
      });
    if (!hasWork) {
      result.openKeys.push(key);
      continue;
    }
    result.candidates.push({
      key,
      delayMs: 0,
      message: {
        title: clip(`Runner ${agent.displayName} is offline`, 100),
        body: 'No check-in for over 15 minutes while work is waiting',
        path: '/work',
        tag: `runner:${String(agent.id)}`,
      },
    });
  }
  return result;
}

export async function collectPushCandidates(db: Db, now: Date): Promise<PushCandidates> {
  const items = await createWorkOverviewService(db, { now: () => now }).listItems();
  const offline = await offlineCandidates(db, items, now);
  return {
    candidates: [...attentionCandidates(items), ...offline.candidates],
    openKeys: offline.openKeys,
  };
}

const LEDGER_LOCK = 727273;

export async function lockPushLedger(tx: Executor): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${LEDGER_LOCK})`);
}

export async function tryLockPushLedger(tx: Executor): Promise<boolean> {
  const result = await tx.execute(
    sql`select pg_try_advisory_xact_lock(${LEDGER_LOCK}) as locked`,
  );
  return result.rows[0]?.locked === true;
}

/** Replaces the ledger with everything that exists now, marked as announced. */
export async function baselinePushEvents(
  tx: Executor,
  current: PushCandidates,
  now: Date,
): Promise<void> {
  await tx.delete(pushEvents);
  if (current.candidates.length === 0) return;
  await tx
    .insert(pushEvents)
    .values(
      current.candidates.map(({ key }) => ({ eventKey: key, firstSeenAt: now, notifiedAt: now })),
    )
    .onConflictDoNothing();
}

/**
 * Brings the ledger up to date and claims what is due. A claim is taken before
 * anything is sent, so each episode is announced at most once.
 */
export async function claimDuePushEvents(
  tx: Executor,
  current: PushCandidates,
  now: Date,
): Promise<PushMessage[]> {
  const open = [...current.candidates.map((candidate) => candidate.key), ...current.openKeys];
  await tx
    .delete(pushEvents)
    .where(open.length > 0 ? notInArray(pushEvents.eventKey, open) : undefined);
  if (current.candidates.length === 0) return [];
  await tx
    .insert(pushEvents)
    .values(current.candidates.map(({ key }) => ({ eventKey: key, firstSeenAt: now })))
    .onConflictDoNothing();

  const messages: PushMessage[] = [];
  for (const { key, delayMs, message } of current.candidates) {
    const claimed = await tx
      .update(pushEvents)
      .set({ notifiedAt: now })
      .where(
        and(
          eq(pushEvents.eventKey, key),
          isNull(pushEvents.notifiedAt),
          lte(pushEvents.firstSeenAt, new Date(now.getTime() - delayMs)),
        ),
      )
      .returning({ id: pushEvents.id });
    if (claimed.length > 0) messages.push(message);
  }
  return messages;
}
