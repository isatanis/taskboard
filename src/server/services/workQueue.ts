import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  agentRuns,
  agents,
  apiTokens,
  issues,
  issueQuestions,
  projects,
  repositories,
  reviewRequests,
  workOrders,
} from '../db/schema.js';
import { ApiError, firstIssueMessage } from '../lib/errors.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { deriveWorkBranch, kindUsesWorkBranch } from '../lib/workBranch.js';
import { buildWorkContext, probeMandatoryContextBudget } from './workContext.js';
import { lockWorkOrderContext } from './workOrders.js';
import {
  assertTokenLive,
  expireDueRuns,
  isExpiredByClock,
  lockRunContext,
  normalizeTokenOwner,
  RUN_LEASE_MS,
  type RunOwner,
} from './runs.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import { insertWorkEvent } from './workEvents.js';
import { factoryRoleAllowsKind } from '../lib/factoryRole.js';
import {
  agentMatchesModelPolicy,
  describeModelPolicyRequirement,
  requiredProfileIds,
  resolveRequiredProfileId,
} from '../lib/modelPolicy.js';
import { loadDuplicateCanonical, loadUnmetPredecessors } from './issueLinks.js';
import {
  acquireWorkRequestSchema,
  waitForWorkRequestSchema,
  WAIT_FOR_WORK_MAX_TIMEOUT_MS,
  type ManagedErrorCode,
  type Acquisition,
  type AcquireWorkRequest,
  type WaitForWorkRequest,
  type WaitForWorkResponse,
  type Work,
  type WorkContextResult,
  type WorkOrderKind,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';
import type { AutomationsService } from './automations.js';
import { isUniqueViolation } from '../db/client.js';
import { workQueueOrder } from './queueOrder.js';

export type AgentRow = typeof agents.$inferSelect;
type RunRow = typeof agentRuns.$inferSelect;
type WorkOrderRow = typeof workOrders.$inferSelect;
type IssueRow = typeof issues.$inferSelect;

/** Poll hint returned with an empty acquisition (no receipt is recorded). */
export const EMPTY_ACQUISITION_RETRY_AFTER_MS = 30_000;
const MAX_ACQUIRE_ATTEMPTS = 5;
/**
 * Bound on context-budget quarantines per unnamed poll (I4): an
 * overflowing head is held once, then selection moves to the next
 * candidate in the SAME poll — but never looping over thousands of
 * overflowing orders in one poll. Excess heads stay queued and are
 * quarantined by later polls (each poll also stops at
 * {@link MAX_ACQUIRE_ATTEMPTS} total attempts), so progress is
 * deterministic and every poll is bounded work.
 */
export const CONTEXT_BUDGET_QUARANTINE_LIMIT_PER_POLL = 5;

export interface WorkQueueServiceDeps {
  now?: () => Date;
  /**
   * Opt-in wake hints (7D): when false/absent, `wait_for_work`
   * refuses cleanly with UNSUPPORTED_PROTOCOL and clients keep
   * polling. Default off — the feature is advertised only when on.
   */
  waitEnabled?: boolean;
  /** Post-commit `run_started` automation hook (7D); absent = no firing. */
  automations?: Pick<AutomationsService, 'runForEvent'>;
}

/** Clamp a requested wait to the 15s transport cap (0 stays immediate). */
export function capWaitTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return WAIT_FOR_WORK_MAX_TIMEOUT_MS;
  }
  return Math.min(WAIT_FOR_WORK_MAX_TIMEOUT_MS, Math.max(0, Math.floor(timeoutMs)));
}

export interface WorkQueueService {
  acquire(owner: RunOwner, input: AcquireWorkRequest): Promise<Acquisition>;
  /**
   * Authorized context for a live run (3A `get_work_context`, versioned
   * in 5B): the current bounded `Work` plus family, decisions, pinned
   * guidance, handoff, known-good commits, dependencies and PRs. When
   * `sinceVersion` equals the issue's current `contextVersion` (checked
   * under the project lock, after the owner/fence checks on both paths)
   * the result is `{ unchanged: true, contextVersion }`; older, future,
   * or omitted versions return the full context. Read-only — effective
   * expiry is computed, never committed, by a read.
   */
  getWorkContext(
    owner: RunOwner,
    runId: number,
    sinceVersion?: number,
  ): Promise<WorkContextResult>;
  /**
   * Bounded wake hint (7D): wait (holding no transaction) until the
   * queue revision of any visible project differs from
   * `afterRevision`, a retry becomes due, or the capped timeout
   * elapses. Returns only `{ revision, changed }` — no ownership, no
   * work, no eligibility: callers re-enter `acquire`, which decides
   * authoritatively under locks.
   */
  waitForWork(owner: RunOwner, input: WaitForWorkRequest): Promise<WaitForWorkResponse>;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/** Internal control-flow signals; never escape the service as-is. */
class LostRace extends Error {}
class CapacityFull extends Error {}
class EmptyPoll extends Error {}

/**
 * Deterministic receipt request id for one poll's quarantine of one
 * order (I4): derived from the poll's own request UUID + order id, so
 * replaying the same poll replays the recorded hold without a second
 * event, while a later retry cycle (fresh poll UUID, after the owner
 * consolidates and retries the order) re-probes the budget afresh
 * instead of replaying the stale hold receipt. Formatted as a v5
 * UUID to satisfy the shared receipt-id pattern.
 */
function derivedContextBudgetHoldRequestId(pollRequestId: string, orderId: number): string {
  const hex = createHash('sha256')
    .update(`acquire_work:${pollRequestId}:context_budget_hold:${orderId}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Receipt replay loader for a recorded context-budget hold. */
async function loadHeldOrderByRef(
  executor: ReceiptExecutor,
  resultRef: string,
): Promise<WorkOrderRow> {
  const match = /^work_order:([1-9][0-9]*)$/.exec(resultRef);
  if (!match) {
    throw new ApiError(409, `Recorded result "${resultRef}" is not a work order reference`);
  }
  const [order] = await executor
    .select()
    .from(workOrders)
    .where(eq(workOrders.id, Number(match[1])))
    .limit(1);
  if (!order) throw new ApiError(409, 'Recorded work order no longer exists');
  return order;
}

/**
 * Revalidate the agent/token pair against current rows: the agent must
 * be registered to exactly this server-side token, must be enabled, and
 * the token must exist unrevoked. Used unlocked as an early refusal and
 * again under the agent lock inside the acquisition transaction.
 */
async function assertAgentUsable(
  executor: Executor,
  agent: AgentRow,
  owner: { tokenId: number },
): Promise<void> {
  if (agent.tokenId !== owner.tokenId) {
    throw new ApiError(403, `Agent ${agent.id} is registered to a different token`, 'NOT_OWNER');
  }
  if (!agent.enabled) {
    throw new ApiError(403, `Agent ${agent.id} (${agent.displayName}) is disabled`, 'NOT_ELIGIBLE');
  }
  const [token] = await executor
    .select({ revokedAt: apiTokens.revokedAt })
    .from(apiTokens)
    .where(eq(apiTokens.id, agent.tokenId))
    .limit(1);
  if (!token || token.revokedAt !== null) {
    throw new ApiError(403, 'Token has been revoked; acquisition is refused', 'NOT_OWNER');
  }
}

async function loadAgentUsable(
  executor: Executor,
  agentId: number,
  owner: { tokenId: number },
): Promise<AgentRow> {
  const [agent] = await executor.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!agent) throw new ApiError(404, `Agent ${agentId} not found`, 'NOT_ELIGIBLE');
  await assertAgentUsable(executor, agent, owner);
  return agent;
}

/**
 * Materialize the wire `Work` for a winner (or a replayed acquisition
 * that is still current) through the one bounded context builder
 * (5B, `workContext.ts`) — prompts are never cached in receipts, so
 * acquisition, replay, and `get_work_context` always render the same
 * prompt for the same run state. A required-content budget overflow
 * surfaces here as the builder's typed `CONTEXT_BUDGET_EXCEEDED` hold.
 */
async function buildWork(
  executor: Pick<Db, 'select' | 'insert' | 'update' | 'delete'>,
  run: RunRow,
  order: WorkOrderRow,
  issue: IssueRow,
): Promise<Work> {
  // The caller states the rendered status explicitly (acquisition
  // passes its post-transition `in_progress` row), keeping this path
  // on the same render input the budget probe projects (Fix G).
  const built = await buildWorkContext(executor, order.id, run.id, {
    renderedStatus: issue.status,
  });
  return built.work;
}

interface CandidateHint {
  issueId: number;
  orderId: number;
  projectId: number;
}

/**
 * The per-agent half of candidacy: repository allowlist, capabilities,
 * strict model profile and factory role.
 */
export function agentMatchesOrder(
  agent: AgentRow,
  snapshot: WorkOrderSnapshot,
  kind: WorkOrderKind,
): boolean {
  const allowedRepos = new Set(agent.allowedRepositoryIds);
  const capabilities = new Set(agent.capabilityLabels);
  return (
    (snapshot.allowedRepositoryIds ?? []).every((id) => allowedRepos.has(id)) &&
    (snapshot.requiredCapabilities ?? []).every((c) => capabilities.has(c)) &&
    // Strict model profile (7A): filtered before ranking, exactly like
    // repositories/capabilities.
    agentMatchesModelPolicy(snapshot.modelPolicy, agent.modelProfile, kind) &&
    factoryRoleAllowsKind(agent.factoryRole, kind)
  );
}

/**
 * Independent review (7C): the delivering agent or token may not review
 * its own delivery. `peekCandidates` states the same rule in SQL.
 */
export function isReviewImplementer(
  review: { implementerAgentId: number | null; implementerTokenId: number | null },
  agent: { id: number; tokenId: number | undefined },
): boolean {
  return review.implementerAgentId === agent.id || review.implementerTokenId === agent.tokenId;
}

/**
 * Unlocked candidate scan (a hint only — every condition is rechecked
 * under locks): managed projects in the agent allowlist, due orders at
 * the current scope version on backlog/todo+agent issues with no open question
 * and no live run, ranked by `workQueueOrder`. Repository
 * scope, repository existence and required capabilities are filtered
 * over the ranked rows before any limit is applied, so ineligible
 * urgent work never starves eligible work behind it.
 */
async function peekCandidates(
  executor: Executor,
  agent: AgentRow,
  input: { issueKey?: string; projectKey?: string },
  resolvedProjectId: number | undefined,
  peekNow: Date,
): Promise<CandidateHint[]> {
  if (agent.allowedProjectIds.length === 0) return [];
  const conditions = [
    inArray(projects.id, agent.allowedProjectIds),
    eq(projects.executionMode, 'managed'),
    sql`(
      ${issues.status}::text = 'backlog'
      or (${issues.status}::text = 'todo' and ${issues.assigneeKind}::text = 'agent')
    )`,
    sql`${workOrders.state}::text in ('queued', 'retry_wait')`,
    sql`(${workOrders.state}::text = 'queued' or ${workOrders.retryAt} is null or ${workOrders.retryAt} <= ${peekNow})`,
    sql`${workOrders.scopeVersion} = ${issues.scopeVersion}`,
    sql`not exists (select 1 from "issue_questions" "q" where "q"."issue_id" = ${issues.id} and "q"."status" = 'open')`,
    sql`not exists (select 1 from "agent_runs" "r" where "r"."issue_id" = ${issues.id} and "r"."state" = 'running')`,
    // Dependency readiness (5A): every direct blocks predecessor must be
    // done (a cancelled predecessor does not satisfy the edge), and a
    // duplicate issue is never automatically selected.
    sql`not exists (select 1 from "issue_links" "l" inner join "issues" "p" on "p"."id" = "l"."source_id" where "l"."target_id" = ${issues.id} and "l"."kind" = 'blocks' and "p"."status"::text <> 'done')`,
    sql`not exists (select 1 from "issue_links" "l" where "l"."source_id" = ${issues.id} and "l"."kind" = 'duplicate_of')`,
    // Independent review (7C): the delivering agent/token is never
    // even a candidate for its own review order, however its profile
    // would otherwise match.
    sql`not exists (select 1 from "review_requests" "rr" where "rr"."review_order_id" = ${workOrders.id} and ("rr"."implementer_agent_id" = ${agent.id} or "rr"."implementer_token_id" = ${agent.tokenId}))`,
    // Reviewable-source gate (Fix D I6b): a review order is a
    // candidate only while its binding is still pending AND the
    // source order is still submitted on an issue still in review.
    // A queued review whose source was accepted/cancelled/superseded
    // (or whose request was cancelled/decided) is stale history,
    // never acquirable work.
    sql`not exists (select 1 from "review_requests" "rr" inner join "work_orders" "so" on "so"."id" = "rr"."source_order_id" inner join "issues" "si" on "si"."id" = "rr"."source_issue_id" where "rr"."review_order_id" = ${workOrders.id} and ("rr"."state"::text <> 'pending' or "so"."state"::text <> 'submitted' or "si"."status"::text <> 'review'))`,
  ];
  if (resolvedProjectId !== undefined) conditions.push(eq(projects.id, resolvedProjectId));
  if (input.issueKey !== undefined) conditions.push(eq(issues.key, input.issueKey));

  const rows = await executor
    .select({ order: workOrders, issue: issues })
    .from(workOrders)
    .innerJoin(issues, eq(workOrders.issueId, issues.id))
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(...conditions))
    .orderBy(...workQueueOrder);

  const neededRepoIds = [
    ...new Set(rows.flatMap((r) => r.order.snapshot.allowedRepositoryIds ?? [])),
  ];
  const existingRepoIds = new Set<number>();
  if (neededRepoIds.length > 0) {
    const repoRows = await executor
      .select({ id: repositories.id })
      .from(repositories)
      .where(inArray(repositories.id, neededRepoIds));
    for (const r of repoRows) existingRepoIds.add(r.id);
  }
  return rows
    .filter((r) => {
      const snapshot = r.order.snapshot;
      const reposExist = (snapshot.allowedRepositoryIds ?? []).every((id) =>
        existingRepoIds.has(id),
      );
      return reposExist && agentMatchesOrder(agent, snapshot, r.order.kind);
    })
    .map((r) => ({
      issueId: r.issue.id,
      orderId: r.order.id,
      projectId: r.issue.projectId,
    }));
}

/**
 * One pending wait per idle runner (7D), keyed by token owner + agent.
 * Module-level on purpose: MCP builds a fresh service per request, so
 * an instance map could never see a second concurrent wait. This is a
 * per-process guard for the single self-hosted server process; the
 * runner's own loop is sequential, so the guard only ever refuses a
 * genuinely duplicated waiter, never a well-behaved consumer.
 */
const pendingWaits = new Map<string, number>();

const waitSleepers = new Set<() => void>();
let waitForWorkReleased = false;

/**
 * Unblock pending `wait_for_work` polls so each returns `{ changed: false }`
 * instead of holding shutdown until the 15s cap.
 */
export function releaseWaitForWorkWaits(): void {
  waitForWorkReleased = true;
  for (const wake of [...waitSleepers]) wake();
}

export function resetWaitForWorkWaits(): void {
  waitForWorkReleased = false;
}

function sleepForWait(ms: number): Promise<void> {
  if (waitForWorkReleased) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waitSleepers.delete(wake);
      resolve();
    }, ms);
    const wake = () => {
      clearTimeout(timer);
      waitSleepers.delete(wake);
      resolve();
    };
    waitSleepers.add(wake);
  });
}

export function createWorkQueueService(db: Db, deps?: WorkQueueServiceDeps): WorkQueueService {
  const now = deps?.now ?? (() => new Date());
  const waitEnabled = deps?.waitEnabled ?? false;
  // Server-side revision poll cadence while a wait is pending.
  const waitPollIntervalMs = 250;
  const automationsHook = deps?.automations;

  /**
   * Durably quarantine one order whose mandatory context blew the
   * prompt budget during an UNNAMED acquisition attempt (I4): the
   * acquisition transaction rolled back on the builder's typed
   * error, so the hold commits in its OWN transaction under the
   * canonical project → issue → order locks (no agent lock is held
   * here — the failed attempt already rolled back), following the
   * existing held pattern (`stop`): order `held` with
   * `holdReason: 'context_budget_exceeded'`, issue projected to
   * `blocked`, one `order_held` work event, receipted under a
   * deterministic child request id (see
   * `derivedContextBudgetHoldRequestId`). The budget is re-probed
   * under the locks with the builder's own mandatory sections at the
   * projected `in_progress` status acquisition renders (Fix G), so a
   * head consolidated in the meantime — or one that already left
   * `queued`/`retry_wait` — is left untouched and the next attempt
   * simply re-selects. The order returns to `queued` only through
   * the existing human `retry` path, which resets the failure count
   * and lets re-acquisition re-probe the budget.
   */
  async function quarantineContextBudgetOrder(args: {
    orderId: number;
    ownerKey: string;
    pollRequestId: string;
    actor: {
      kind: 'agent';
      token?: { tokenId: number; tokenName: string };
    };
  }): Promise<void> {
    await withReceipt(
      db,
      {
        ownerKey: args.ownerKey,
        operation: 'hold_context_budget_exceeded',
        requestId: derivedContextBudgetHoldRequestId(args.pollRequestId, args.orderId),
        input: { orderId: args.orderId },
      },
      async (tx) => {
        const ctx = await lockWorkOrderContext(tx, args.orderId);
        const resultRef = `work_order:${args.orderId}`;
        if (
          (ctx.order.state !== 'queued' && ctx.order.state !== 'retry_wait') ||
          ctx.order.scopeVersion !== ctx.issue.scopeVersion
        ) {
          return { resultRef, value: ctx.order };
        }
        const probe = await probeMandatoryContextBudget(tx, args.orderId);
        if (!probe.exceeds) {
          return { resultRef, value: ctx.order };
        }
        const at = now();
        const [updated] = await tx
          .update(workOrders)
          .set({ state: 'held', holdReason: 'context_budget_exceeded', retryAt: null })
          .where(eq(workOrders.id, args.orderId))
          .returning();
        await transitionIssue(tx, ctx.issue, {
          actor: args.actor,
          cause: 'work_order',
          toStatus: 'blocked',
          at,
          statusPayloadExtra: { workOrderId: args.orderId, managedContextBudgetHold: true },
        });
        await insertWorkEvent(tx, {
          issueId: ctx.issue.id,
          orderId: args.orderId,
          kind: 'order_held',
          at,
          actorKind: 'agent',
          reason: 'context_budget_exceeded',
          fromState: ctx.order.state,
          toState: 'held',
        });
        return { resultRef, value: updated ?? ctx.order };
      },
      loadHeldOrderByRef,
    );
  }

  async function acquire(owner: RunOwner, rawInput: AcquireWorkRequest): Promise<Acquisition> {
    const normalized = normalizeTokenOwner(owner);
    const parsed = acquireWorkRequestSchema.safeParse(rawInput);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    const input = {
      agentId: parsed.data.agentId,
      issueKey: parsed.data.issueKey?.trim().toUpperCase(),
      projectKey: parsed.data.projectKey?.trim().toUpperCase(),
      requestId: parsed.data.requestId,
    };

    // Early refusal for an unusable agent/token (also the authoritative
    // answer on an empty queue); the transaction revalidates under the
    // agent lock before any slot is consumed.
    const prelimAgent = await loadAgentUsable(db, input.agentId, normalized);
    // An agent asking for work is no longer paused.
    if (prelimAgent.pausedUntil !== null) {
      await db
        .update(agents)
        .set({ pauseReason: null, pausedUntil: null })
        .where(eq(agents.id, prelimAgent.id));
    }

    let resolvedProjectId: number | undefined;
    if (input.projectKey !== undefined) {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.keyPrefix, input.projectKey))
        .limit(1);
      if (!project) throw new ApiError(404, `Project ${input.projectKey} not found`, 'NOT_ELIGIBLE');
      resolvedProjectId = project.id;
    }

    const actor = normalized.tokenName
      ? { kind: 'agent' as const, token: { tokenId: normalized.tokenId, tokenName: normalized.tokenName } }
      : { kind: 'agent' as const };

    // Captured inside the winning transaction for the one post-commit
    // `run_started` automation hook (7D); a replay never reaches the
    // executor, so the hook fires exactly once per acquired run.
    let startedRunId: number | undefined;
    let startedIssueId: number | undefined;
    // I4: the candidate the current attempt is building for, set only
    // inside the execute path — a budget failure on the REPLAY loader
    // (an already-running lease) must never quarantine anything.
    let attemptedOrderId: number | undefined;
    let quarantinesThisPoll = 0;
    // Defense-in-depth (Fix G): an order whose acquisition just failed
    // the context budget is never reselected within the same poll.
    // Quarantine normally holds it, removing it from candidacy; this
    // set guarantees the loop still moves on if the quarantine
    // re-probe ever disagrees with the builder — the exact shape of
    // the boundary starvation this guards against.
    const budgetExcludedOrderIds = new Set<number>();

    for (let attemptIndex = 0; attemptIndex < MAX_ACQUIRE_ATTEMPTS; attemptIndex += 1) {
      attemptedOrderId = undefined;
      // Reap expired leases (small batches) so capacity and candidate
      // scans see effective state; each reap takes its own project lock.
      const reapProjectIds =
        resolvedProjectId !== undefined
          ? prelimAgent.allowedProjectIds.includes(resolvedProjectId)
            ? [resolvedProjectId]
            : []
          : prelimAgent.allowedProjectIds;
      for (const projectId of reapProjectIds) {
        await expireDueRuns(db, projectId, 25, now);
      }

      const failCandidate = (reason: string, code: ManagedErrorCode = 'NOT_ELIGIBLE'): never => {
        if (input.issueKey !== undefined) throw new ApiError(409, reason, code);
        throw new LostRace(reason);
      };

      try {
        const outcome = await withReceipt<Acquisition>(
          db,
          {
            ownerKey: normalized.ownerKey,
            operation: 'acquire_work',
            requestId: input.requestId,
            input: {
              agentId: input.agentId,
              issueKey: input.issueKey ?? null,
              projectKey: input.projectKey ?? null,
            },
          },
          async (tx) => {
            // Peek inside the receipt transaction so a recorded replay
            // is detected by withReceipt before any candidate scan: an
            // empty poll throws EmptyPoll, rolling the reservation back
            // (empty polls create no receipts) and returning no work.
            const hints = (
              await peekCandidates(tx, prelimAgent, input, resolvedProjectId, now())
            ).filter((hint) => !budgetExcludedOrderIds.has(hint.orderId));
            if (hints.length === 0) {
              if (input.issueKey !== undefined) {
                const [namedIssue] = await tx
                  .select({ id: issues.id })
                  .from(issues)
                  .where(eq(issues.key, input.issueKey))
                  .limit(1);
                if (!namedIssue) throw new ApiError(404, `Issue ${input.issueKey} not found`, 'NOT_ELIGIBLE');
                // Dependency reasons name the unmet predecessors / canonical
                // issue explicitly instead of the generic ineligibility text.
                const namedUnmet = await loadUnmetPredecessors(tx, namedIssue.id);
                if (namedUnmet.length > 0) {
                  throw new ApiError(
                    409,
                    `Issue ${input.issueKey} is blocked by unmet predecessor(s): ${namedUnmet
                      .map((p) => `${p.key} (${p.status})`)
                      .join(', ')}; a predecessor must be done before this work can be acquired`,
                    'NOT_ELIGIBLE',
                  );
                }
                const namedDuplicate = await loadDuplicateCanonical(tx, namedIssue.id);
                if (namedDuplicate !== null) {
                  throw new ApiError(
                    409,
                    `Issue ${input.issueKey} is a duplicate of ${namedDuplicate.key}; automatic selection is disabled until the duplicate link is resolved`,
                    'NOT_ELIGIBLE',
                  );
                }
                // Strict model profile (7A): name the exact requirement
                // instead of the generic ineligibility text when this
                // agent's registered profile is why the named work
                // waits — a different profile is never substituted.
                const [namedOrder] = await tx
                  .select({
                    id: workOrders.id,
                    snapshot: workOrders.snapshot,
                    kind: workOrders.kind,
                    state: workOrders.state,
                    holdReason: workOrders.holdReason,
                  })
                  .from(workOrders)
                  .where(
                    and(
                      eq(workOrders.issueId, namedIssue.id),
                      sql`${workOrders.state}::text not in ('accepted', 'superseded', 'cancelled')`,
                    ),
                  )
                  .orderBy(desc(workOrders.id))
                  .limit(1);
                // Independent review (7C): name the same-agent refusal
                // explicitly when this agent delivered the revision
                // under review — independence is never waived by a
                // matching profile.
                if (namedOrder && namedOrder.kind === 'review') {
                  const [namedReview] = await tx
                    .select({
                      implementerAgentId: reviewRequests.implementerAgentId,
                      implementerTokenId: reviewRequests.implementerTokenId,
                      state: reviewRequests.state,
                      sourceOrderId: reviewRequests.sourceOrderId,
                      sourceIssueId: reviewRequests.sourceIssueId,
                    })
                    .from(reviewRequests)
                    .where(eq(reviewRequests.reviewOrderId, namedOrder.id))
                    .limit(1);
                  if (namedReview) {
                    const [namedSourceOrder] = await tx
                      .select({ state: workOrders.state })
                      .from(workOrders)
                      .where(eq(workOrders.id, namedReview.sourceOrderId))
                      .limit(1);
                    const [namedSourceIssue] = await tx
                      .select({ status: issues.status })
                      .from(issues)
                      .where(eq(issues.id, namedReview.sourceIssueId))
                      .limit(1);
                    if (
                      namedReview.state !== 'pending' ||
                      namedSourceOrder?.state !== 'submitted' ||
                      namedSourceIssue?.status !== 'review'
                    ) {
                      throw new ApiError(
                        409,
                        `Issue ${input.issueKey} is an independent review whose source is no longer awaiting review (source order ${namedSourceOrder?.state ?? 'missing'}, request ${namedReview.state}); the review is stale and is never acquired`,
                        'NOT_ELIGIBLE',
                      );
                    }
                  }
                  const namedAgentRow = await tx
                    .select({ tokenId: agents.tokenId })
                    .from(agents)
                    .where(eq(agents.id, input.agentId))
                    .limit(1);
                  if (
                    namedReview &&
                    isReviewImplementer(namedReview, {
                      id: input.agentId,
                      tokenId: namedAgentRow[0]?.tokenId,
                    })
                  ) {
                    throw new ApiError(
                      409,
                      `Issue ${input.issueKey} is an independent review of a delivery by this same agent (implementer agent ${namedReview.implementerAgentId}); self-review is forbidden — a different registered agent must review it`,
                      'NOT_ELIGIBLE',
                    );
                  }
                }
                const namedRow = await tx
                  .select({ modelProfile: agents.modelProfile })
                  .from(agents)
                  .where(eq(agents.id, input.agentId))
                  .limit(1);
                if (
                  namedOrder &&
                  !agentMatchesModelPolicy(
                    namedOrder.snapshot.modelPolicy,
                    namedRow[0]?.modelProfile ?? null,
                    namedOrder.kind,
                  )
                ) {
                  throw new ApiError(
                    409,
                    `Issue ${input.issueKey} requires ${describeModelPolicyRequirement(namedOrder.snapshot.modelPolicy)} (required profile: ${requiredProfileIds(namedOrder.snapshot.modelPolicy).join(', ')}), but agent ${input.agentId} is registered with ${namedRow[0]?.modelProfile?.profileId ?? 'no model profile'}; strict model profiles are never substituted, so this work stays queued until an agent with a matching profile acquires it`,
                    'NOT_ELIGIBLE',
                  );
                }
                // Held for an over-budget mandatory context (I4): a
                // named start still refuses with the typed budget
                // error (the automated poll quarantined the head; the
                // owner-initiated named start never holds anything
                // itself) and names the way back — consolidate, then
                // retry the held order so acquisition re-probes.
                if (
                  namedOrder &&
                  namedOrder.state === 'held' &&
                  namedOrder.holdReason === 'context_budget_exceeded'
                ) {
                  const probe = await probeMandatoryContextBudget(tx, namedOrder.id);
                  throw new ApiError(
                    409,
                    probe.exceeds
                      ? `CONTEXT_BUDGET_EXCEEDED: required context for ${input.issueKey} is ${probe.mandatoryBytes} bytes, over the 24 KiB (${probe.budgetBytes} bytes) prompt budget; the order is held for human consolidation — consolidate or supersede decisions with the owner, then retry the held order; the prompt was not truncated`
                      : `CONTEXT_BUDGET_EXCEEDED: required context for ${input.issueKey} now fits the 24 KiB prompt budget, but its order is still held from an earlier over-budget attempt; retry the held order to re-queue it before starting work`,
                    'CONTEXT_BUDGET_EXCEEDED',
                  );
                }
                throw new ApiError(
                  409,
                  `Issue ${input.issueKey} is not currently acquirable by this agent; check project mode (managed admits work, paused/legacy do not), approval, due time, allowlists, capabilities and repositories`,
                  'NOT_ELIGIBLE',
                );
              }
              throw new EmptyPoll();
            }
            const hint = hints[0];
            attemptedOrderId = hint.orderId;

            // Lock-hierarchy exception (controller decision): the
            // CONTRACT order is project row first, then agent — but
            // capacity spans projects, so acquisition takes the agent
            // lock BEFORE its single project lock. This stays
            // deadlock-free only because no project-first path
            // (workOrders, runs heartbeat/progress/release/expireDue,
            // issue transitions) ever acquires the agent lock:
            // same-agent acquirers serialize here before any project
            // lock, cross-agent acquirers serialize on the project
            // lock, and project-first holders always finish without
            // waiting on this lock. Exactly one project lock follows;
            // a lost race aborts (LostRace) and the outer loop
            // reselects in a fresh transaction. INVARIANT for 3A
            // adapters: never take the agent lock while holding a
            // project lock, and never take a second project lock
            // after the agent lock — either reintroduces inversion.
            // (Capacity is counted across projects under this lock.)
            //
            // The agent row is locked FOR NO KEY UPDATE, never
            // FOR UPDATE (Fix B I2): NO KEY UPDATE still serializes
            // acquirers against each other (it conflicts with
            // itself), but it is FOR KEY SHARE-compatible — and
            // project-first paths DO touch the agents row implicitly:
            // review creation inserts review_requests.implementer_
            // agent_id and verdict recording updates reviewer_agent_id
            // (reviews.ts) under the project lock, and each FK check
            // takes FOR KEY SHARE on the agents row. Against a
            // FOR UPDATE acquirer lock that KEY SHARE would wait on
            // the acquirer while the acquirer waits on the review's
            // project lock — a deadlock cycle. NO KEY UPDATE lets the
            // FK insert proceed and the project-first holder finish.
            // INVARIANT: no path may take the agents row FOR UPDATE.
            const [lockedAgent] = await tx
              .select()
              .from(agents)
              .where(eq(agents.id, input.agentId))
              .for('no key update')
              .limit(1);
            if (!lockedAgent) throw new ApiError(404, `Agent ${input.agentId} not found`, 'NOT_ELIGIBLE');
            await assertAgentUsable(tx, lockedAgent, normalized);
            const agent: AgentRow = lockedAgent;

            await lockProjectRow(tx, hint.projectId);
            const issue = await lockIssueRow(tx, hint.issueId);
            const [order] = await tx
              .select()
              .from(workOrders)
              .where(eq(workOrders.id, hint.orderId))
              .for('update')
              .limit(1);
            if (!order) failCandidate(`Work order ${hint.orderId} no longer exists`);
            const [project] = await tx
              .select()
              .from(projects)
              .where(eq(projects.id, hint.projectId))
              .limit(1);
            if (!project) failCandidate(`Project ${hint.projectId} no longer exists`);

            const at = now();
            const snapshot = order.snapshot;
            if (project.executionMode !== 'managed') {
              failCandidate(
                `Project ${project.keyPrefix} is ${project.executionMode}; managed acquisition admits work only in managed projects (paused disables admission)`,
              );
            }
            if (input.issueKey !== undefined && issue.key !== input.issueKey) {
              failCandidate(`Issue ${issue.key} does not match named issue ${input.issueKey}`);
            }
            if (resolvedProjectId !== undefined && project.id !== resolvedProjectId) {
              failCandidate(`Issue ${issue.key} is not in project ${input.projectKey}`);
            }
            if (!agent.allowedProjectIds.includes(project.id)) {
              failCandidate(
                `Agent ${agent.id} is not allowed on project ${project.keyPrefix}`,
              );
            }
            if (order.state === 'retry_wait') {
              if (order.retryAt !== null && order.retryAt.getTime() > at.getTime()) {
                failCandidate(
                  `Work order ${order.id} for ${issue.key} is in retry cooldown until ${order.retryAt.toISOString()}`,
                );
              }
            } else if (order.state !== 'queued') {
              failCandidate(
                `Work order ${order.id} for ${issue.key} is ${order.state}, not queued work`,
              );
            }
            if (
              issue.status !== 'backlog' &&
              !(issue.status === 'todo' && issue.assigneeKind === 'agent')
            ) {
              failCandidate(
                `Issue ${issue.key} is ${issue.status}/${issue.assigneeKind}, not queued backlog or leftover todo+agent work`,
              );
            }
            if (order.scopeVersion !== issue.scopeVersion) {
              failCandidate(
                `Scope version mismatch for ${issue.key}: approved at ${order.scopeVersion}, current scope is ${issue.scopeVersion}`,
                'SCOPE_CHANGED',
              );
            }
            // Dependency readiness rechecked under the project lock (5A):
            // the peek is only a hint, so a predecessor reopened or a
            // duplicate link added after the peek must still refuse here.
            const unmetPredecessors = await loadUnmetPredecessors(tx, issue.id);
            if (unmetPredecessors.length > 0) {
              failCandidate(
                `Issue ${issue.key} is blocked by unmet predecessor(s): ${unmetPredecessors
                  .map((p) => `${p.key} (${p.status})`)
                  .join(', ')}; a predecessor must be done before this work can be acquired`,
              );
            }
            const duplicateCanonical = await loadDuplicateCanonical(tx, issue.id);
            if (duplicateCanonical !== null) {
              failCandidate(
                `Issue ${issue.key} is a duplicate of ${duplicateCanonical.key}; automatic selection is disabled until the duplicate link is resolved`,
              );
            }
            const [openQuestion] = await tx
              .select({ id: issueQuestions.id })
              .from(issueQuestions)
              .where(
                and(eq(issueQuestions.issueId, issue.id), eq(issueQuestions.status, 'open')),
              )
              .limit(1);
            if (openQuestion) {
              failCandidate(`Issue ${issue.key} has an open question and cannot be acquired`);
            }
            const liveRuns = await tx
              .select()
              .from(agentRuns)
              .where(and(eq(agentRuns.issueId, issue.id), eq(agentRuns.state, 'running')));
            if (liveRuns.length > 0) {
              if (liveRuns.some((r) => !isExpiredByClock(r, at))) {
                failCandidate(`Issue ${issue.key} already has a running attempt`);
              }
              // Expired but not yet reaped: reselect after a reap pass,
              // even for named starts.
              throw new LostRace(`Issue ${issue.key} has an expired attempt awaiting reap`);
            }
            const allowedRepoIds = snapshot.allowedRepositoryIds ?? [];
            if (!allowedRepoIds.every((id) => agent.allowedRepositoryIds.includes(id))) {
              failCandidate(
                `Agent ${agent.id} repository allowlist does not cover the approved repositories for ${issue.key}`,
              );
            }
            if (allowedRepoIds.length > 0) {
              const repoRows = await tx
                .select({ id: repositories.id })
                .from(repositories)
                .where(inArray(repositories.id, allowedRepoIds));
              if (repoRows.length !== new Set(allowedRepoIds).size) {
                failCandidate(`Approved repositories for ${issue.key} no longer all exist`);
              }
            }
            const missingCaps = (snapshot.requiredCapabilities ?? []).filter(
              (c) => !agent.capabilityLabels.includes(c),
            );
            if (missingCaps.length > 0) {
              failCandidate(
                `Agent ${agent.id} lacks required capabilities for ${issue.key}: ${missingCaps.join(', ')}`,
              );
            }
            // Strict model profile rechecked under lock (7A): the
            // peek is only a hint, and a profile/kind drift between
            // peek and lock must still refuse — never substituted.
            if (!agentMatchesModelPolicy(snapshot.modelPolicy, agent.modelProfile, order.kind)) {
              failCandidate(
                `Agent ${agent.id} model profile ${agent.modelProfile?.profileId ?? 'none declared'} does not match the strict model policy for ${issue.key} (required: ${describeModelPolicyRequirement(snapshot.modelPolicy)}); a different model profile is never substituted`,
              );
            }
            if (!factoryRoleAllowsKind(agent.factoryRole, order.kind)) {
              failCandidate(
                `Agent ${agent.id} factory role ${agent.factoryRole ?? 'unset'} cannot acquire ${order.kind} work for ${issue.key}`,
              );
            }
            // Independence rechecked under lock (7C): the peek is only
            // a hint, and the implementer must never acquire its own
            // review even when its profile matches exactly.
            if (order.kind === 'review') {
              const [reviewBinding] = await tx
                .select({
                  implementerAgentId: reviewRequests.implementerAgentId,
                  implementerTokenId: reviewRequests.implementerTokenId,
                  state: reviewRequests.state,
                  sourceOrderId: reviewRequests.sourceOrderId,
                  sourceIssueId: reviewRequests.sourceIssueId,
                })
                .from(reviewRequests)
                .where(eq(reviewRequests.reviewOrderId, order.id))
                .limit(1);
              // Reviewable-source gate rechecked under the project
              // lock (Fix D I6b): the peek is only a hint, and a
              // source that left submitted/review (accepted,
              // cancelled or superseded) — or a request no longer
              // pending — makes this review stale, never acquirable.
              let sourceReviewable = false;
              if (reviewBinding && reviewBinding.state === 'pending') {
                const [sourceOrderRow] = await tx
                  .select({ state: workOrders.state })
                  .from(workOrders)
                  .where(eq(workOrders.id, reviewBinding.sourceOrderId))
                  .limit(1);
                const [sourceIssueRow] = await tx
                  .select({ status: issues.status })
                  .from(issues)
                  .where(eq(issues.id, reviewBinding.sourceIssueId))
                  .limit(1);
                sourceReviewable =
                  sourceOrderRow?.state === 'submitted' && sourceIssueRow?.status === 'review';
              }
              if (
                !reviewBinding ||
                !sourceReviewable ||
                isReviewImplementer(reviewBinding, agent)
              ) {
                failCandidate(
                  `Agent ${agent.id} is the implementer of the delivery under review in ${issue.key} (or the order has no independent review binding, or its source is no longer awaiting review); self-review is forbidden and stale reviews are never acquired — a different registered agent must review a still-submitted source`,
                );
              }
            }
            const [slotRow] = await tx
              .select({ value: sql<number>`count(*)::int` })
              .from(agentRuns)
              .where(
                and(
                  eq(agentRuns.agentId, agent.id),
                  eq(agentRuns.state, 'running'),
                  sql`${agentRuns.expiresAt} is not null and ${agentRuns.expiresAt} > ${at}`,
                ),
              )
              .limit(1);
            if ((slotRow?.value ?? 0) >= agent.capacity) {
              if (input.issueKey !== undefined) {
                throw new ApiError(
                  409,
                  `Agent ${agent.id} is at capacity (${agent.capacity} running slot(s))`,
                  'CAPACITY',
                );
              }
              throw new CapacityFull();
            }

            const [maxRow] = await tx
              .select({ value: sql<number | null>`max(${agentRuns.attempt})` })
              .from(agentRuns)
              .where(eq(agentRuns.orderId, order.id))
              .limit(1);
            const attemptOrdinal = (maxRow?.value ?? 0) + 1;
            const expiresAt = new Date(at.getTime() + RUN_LEASE_MS);
            let runRow: RunRow;
            try {
              const [inserted] = await tx
                .insert(agentRuns)
                .values({
                  orderId: order.id,
                  issueId: issue.id,
                  agentId: agent.id,
                  ownerTokenId: normalized.tokenId,
                  attempt: attemptOrdinal,
                  state: 'running',
                  startedAt: at,
                  heartbeatAt: at,
                  expiresAt,
                  agentDisplayName: agent.displayName,
                  runnerLabel: agent.runnerLabel,
                  // Requested vs observed profile identities (7A),
                  // stored separately at acquisition: requested is
                  // the snapshot policy's resolved profile (the
                  // matched list entry for `allowed`), observed is
                  // this agent's registered profile.
                  requestedModelProfileId: snapshot.modelPolicy
                    ? (resolveRequiredProfileId(snapshot.modelPolicy) ??
                      agent.modelProfile?.profileId ??
                      null)
                    : null,
                  observedModelProfileId: agent.modelProfile?.profileId ?? null,
                })
                .returning();
              runRow = inserted;
            } catch (err) {
              if (isUniqueViolation(err)) throw new LostRace('concurrent attempt won the run slot');
              throw err;
            }

            await tx
              .update(workOrders)
              .set({ state: 'running', retryAt: null, holdReason: null })
              .where(eq(workOrders.id, order.id));
            await insertWorkEvent(tx, {
              issueId: issue.id,
              orderId: order.id,
              runId: runRow.id,
              kind: 'run_started',
              at,
              actorKind: 'agent',
              fromState: order.state,
              toState: 'running',
            });
            startedRunId = runRow.id;
            startedIssueId = issue.id;
            const transition = await transitionIssue(tx, issue, {
              actor,
              cause: 'work_order',
              toStatus: 'in_progress',
              toAssigneeKind: 'agent',
              at,
              statusPayloadExtra: {
                workOrderId: order.id,
                runId: runRow.id,
                managedAcquire: true,
                attempt: attemptOrdinal,
              },
            });
            await tx
              .update(agents)
              .set({ lastSeenAt: at })
              .where(eq(agents.id, agent.id));
            // One issue, one branch: assigned at the first implement-like
            // acquisition under the issue lock and never rewritten, so
            // every later repair or retry reuses the same branch and PR.
            if (kindUsesWorkBranch(order.kind) && issue.workBranch === null) {
              await tx
                .update(issues)
                .set({ workBranch: deriveWorkBranch(issue.key, issue.title) })
                .where(and(eq(issues.id, issue.id), isNull(issues.workBranch)));
            }

            // Final readiness check after the projection writes.
            const [orderCheck] = await tx
              .select()
              .from(workOrders)
              .where(eq(workOrders.id, order.id))
              .limit(1);
            if (
              !orderCheck ||
              orderCheck.state !== 'running' ||
              orderCheck.scopeVersion !== issue.scopeVersion ||
              transition.after.status !== 'in_progress'
            ) {
              throw new LostRace('final readiness check failed after acquisition writes');
            }
            const work = await buildWork(tx, runRow, orderCheck, transition.after);
            // Acquisition context size, measured server-side from the
            // built prompt (6B) — independent of the self-reported
            // token estimates that arrive only with terminal usage.
            await tx
              .update(agentRuns)
              .set({ contextBytes: Buffer.byteLength(work.prompt, 'utf8') })
              .where(eq(agentRuns.id, runRow.id));
            return {
              resultRef: `agent_run:${runRow.id}`,
              value: { work, retryAfterMs: 0 } satisfies Acquisition,
            };
          },
          async (executor: ReceiptExecutor, resultRef: string) => {
            // Replay path: re-run the FULL acquisition gate under lock
            // before reconstructing any prompt. Identity failures
            // (disabled agent, revoked/mismatched token) refuse 403;
            // eligibility drift since the original acquisition — paused
            // or legacy mode, project/repository de-scope, lost
            // capability, scope drift, expired or transferred lease —
            // refuses STALE_RUN. A de-scoped or revoked-mid-flight agent
            // replaying its UUID must never receive the prompt. The gate
            // takes the agent lock first, then the single project lock
            // — the same documented hierarchy exception as acquisition,
            // including FOR NO KEY UPDATE on the agents row (Fix B I2:
            // FK KEY SHARE from project-first review writes must stay
            // compatible). Transaction participation (Fix B I3): when
            // `withReceipt` invokes this loader inside its receipt
            // transaction (recorded-receipt path), the gate runs on
            // that same connection; only the plain-executor path
            // (race loser outside any transaction) opens its own.
            // Opening a nested top-level transaction on the recorded
            // path would hold two pooled connections per replay and
            // exhaust the pool under concurrent same-UUID replays.
            const match = /^agent_run:([1-9][0-9]*)$/.exec(resultRef);
            const stale = () =>
              new ApiError(
                409,
                `STALE_RUN: recorded acquisition ${resultRef} is no longer a current lease`,
                'STALE_RUN',
              );
            if (!match) throw stale();
            const runGate = async (tx: Executor): Promise<Acquisition> => {
              const [peek] = await tx
                .select({
                  orderId: agentRuns.orderId,
                  issueId: agentRuns.issueId,
                  agentId: agentRuns.agentId,
                  ownerTokenId: agentRuns.ownerTokenId,
                })
                .from(agentRuns)
                .where(eq(agentRuns.id, Number(match[1])))
                .limit(1);
              if (!peek) throw stale();
              if (peek.ownerTokenId !== normalized.tokenId || peek.agentId !== input.agentId) {
                throw stale();
              }
              const [lockedAgent] = await tx
                .select()
                .from(agents)
                .where(eq(agents.id, peek.agentId))
                .for('no key update')
                .limit(1);
              if (!lockedAgent) throw stale();
              await assertAgentUsable(tx, lockedAgent, normalized);
              const [issuePeek] = await tx
                .select({ projectId: issues.projectId })
                .from(issues)
                .where(eq(issues.id, peek.issueId))
                .limit(1);
              if (!issuePeek) throw stale();
              await lockProjectRow(tx, issuePeek.projectId);
              const issue = await lockIssueRow(tx, peek.issueId);
              const [order] = await tx
                .select()
                .from(workOrders)
                .where(eq(workOrders.id, peek.orderId))
                .for('update')
                .limit(1);
              const [run] = await tx
                .select()
                .from(agentRuns)
                .where(eq(agentRuns.id, Number(match[1])))
                .for('update')
                .limit(1);
              const [project] = await tx
                .select()
                .from(projects)
                .where(eq(projects.id, issuePeek.projectId))
                .limit(1);
              if (!order || !run || !project) throw stale();
              const at = now();
              const snapshot = order.snapshot;
              const allowedRepoIds = snapshot.allowedRepositoryIds ?? [];
              let reposExist = true;
              if (allowedRepoIds.length > 0) {
                const repoRows = await tx
                  .select({ id: repositories.id })
                  .from(repositories)
                  .where(inArray(repositories.id, allowedRepoIds));
                reposExist = repoRows.length === new Set(allowedRepoIds).size;
              }
              const replayUnmet = await loadUnmetPredecessors(tx, issue.id);
              const replayDuplicate = await loadDuplicateCanonical(tx, issue.id);
              // Independence drift (7C): a replayed review lease whose
              // agent/token is the implementer is stale, never re-served.
              let replaySelfReview = false;
              if (order.kind === 'review') {
                const [replayBinding] = await tx
                  .select({
                    implementerAgentId: reviewRequests.implementerAgentId,
                    implementerTokenId: reviewRequests.implementerTokenId,
                    state: reviewRequests.state,
                    sourceOrderId: reviewRequests.sourceOrderId,
                    sourceIssueId: reviewRequests.sourceIssueId,
                  })
                  .from(reviewRequests)
                  .where(eq(reviewRequests.reviewOrderId, order.id))
                  .limit(1);
                // Stale-review drift (Fix D I6b): a replayed lease
                // whose source left submitted/review, or whose
                // request is no longer pending, is stale — the
                // prompt is never re-served for a dead review.
                let replaySourceReviewable = false;
                if (replayBinding && replayBinding.state === 'pending') {
                  const [replaySourceOrder] = await tx
                    .select({ state: workOrders.state })
                    .from(workOrders)
                    .where(eq(workOrders.id, replayBinding.sourceOrderId))
                    .limit(1);
                  const [replaySourceIssue] = await tx
                    .select({ status: issues.status })
                    .from(issues)
                    .where(eq(issues.id, replayBinding.sourceIssueId))
                    .limit(1);
                  replaySourceReviewable =
                    replaySourceOrder?.state === 'submitted' &&
                    replaySourceIssue?.status === 'review';
                }
                replaySelfReview =
                  !replayBinding ||
                  !replaySourceReviewable ||
                  replayBinding.implementerAgentId === lockedAgent.id ||
                  replayBinding.implementerTokenId === lockedAgent.tokenId;
              }
              if (
                project.executionMode !== 'managed' ||
                !lockedAgent.allowedProjectIds.includes(project.id) ||
                run.state !== 'running' ||
                order.state !== 'running' ||
                order.scopeVersion !== issue.scopeVersion ||
                replayUnmet.length > 0 ||
                replaySelfReview ||
                replayDuplicate !== null ||
                isExpiredByClock(run, at) ||
                !allowedRepoIds.every((id) => lockedAgent.allowedRepositoryIds.includes(id)) ||
                !reposExist ||
                !(snapshot.requiredCapabilities ?? []).every((c) =>
                  lockedAgent.capabilityLabels.includes(c),
                ) ||
                // Strict profile drift since acquisition (7A): a
                // replayed lease whose registered profile no longer
                // matches the snapshot policy is stale, never re-served.
                !agentMatchesModelPolicy(
                  snapshot.modelPolicy,
                  lockedAgent.modelProfile,
                  order.kind,
                ) ||
                !factoryRoleAllowsKind(lockedAgent.factoryRole, order.kind)
              ) {
                throw stale();
              }
              const work = await buildWork(tx, run, order, issue);
              return { work, retryAfterMs: 0 } satisfies Acquisition;
            };
            return executor === db
              ? db.transaction((tx) => runGate(tx))
              : runGate(executor as Executor);
          },
        );
        const acquisition = outcome.value;
        // Post-commit `run_started` hook (7D): best effort only — the
        // acquisition already committed, a failing rule is logged and
        // never fails the claim, and a replay never refires.
        if (
          !outcome.replayed &&
          automationsHook &&
          acquisition.work !== null &&
          startedRunId !== undefined &&
          startedIssueId !== undefined
        ) {
          try {
            await automationsHook.runForEvent({
              type: 'run_started',
              issueId: startedIssueId,
              runId: startedRunId,
            });
          } catch (err) {
            console.error('Automation evaluation failed', err);
          }
        }
        return acquisition;
      } catch (err) {
        // Context-budget quarantine (I4): an UNNAMED poll whose top
        // candidate's mandatory context exceeds the prompt budget
        // holds that head durably (its acquisition transaction just
        // rolled back) and reselects in the SAME poll instead of
        // failing every cycle forever. Bounded per poll: past the
        // quarantine cap the poll returns empty and later polls
        // continue. A NAMED start never quarantines — the typed
        // CONTEXT_BUDGET_EXCEEDED error propagates untouched and the
        // order stays queued for the owner to consolidate.
        if (
          err instanceof ApiError &&
          err.code === 'CONTEXT_BUDGET_EXCEEDED' &&
          input.issueKey === undefined &&
          attemptedOrderId !== undefined
        ) {
          if (quarantinesThisPoll >= CONTEXT_BUDGET_QUARANTINE_LIMIT_PER_POLL) {
            return { work: null, retryAfterMs: EMPTY_ACQUISITION_RETRY_AFTER_MS };
          }
          quarantinesThisPoll += 1;
          budgetExcludedOrderIds.add(attemptedOrderId);
          await quarantineContextBudgetOrder({
            orderId: attemptedOrderId,
            ownerKey: normalized.ownerKey,
            pollRequestId: input.requestId,
            actor,
          });
          continue;
        }
        if (err instanceof CapacityFull || err instanceof EmptyPoll) {
          return { work: null, retryAfterMs: EMPTY_ACQUISITION_RETRY_AFTER_MS };
        }
        if (err instanceof LostRace) {
          continue;
        }
        throw err;
      }
    }

    if (input.issueKey !== undefined) {
      throw new ApiError(
        409,
        `Issue ${input.issueKey} could not be acquired after repeated contention; retry the named start`,
        'NOT_ELIGIBLE',
      );
    }
    return { work: null, retryAfterMs: EMPTY_ACQUISITION_RETRY_AFTER_MS };
  }

  async function getWorkContext(
    owner: RunOwner,
    runId: number,
    sinceVersion?: number,
  ): Promise<WorkContextResult> {
    if (!Number.isInteger(runId) || runId < 1) {
      throw new ApiError(400, 'Run id must be a positive integer', 'INVALID_RESULT');
    }
    const normalized = normalizeTokenOwner(owner);
    return db.transaction(async (tx) => {
      // Project-first lock chain (shared with runs.ts); this read
      // takes no agent lock, preserving acquisition's documented
      // agent-before-project exception.
      const ctx = await lockRunContext(tx, runId);
      // Active-owner guard: ownership and token liveness come from the
      // authenticated context only, never from a run payload.
      if (ctx.run.ownerTokenId !== normalized.tokenId) {
        throw new ApiError(403, `Run ${ctx.run.id} is owned by a different token`, 'NOT_OWNER');
      }
      await assertTokenLive(tx, normalized.tokenId);
      if (ctx.order.state !== 'running' || ctx.run.state !== 'running') {
        throw new ApiError(
          409,
          `Run ${ctx.run.id} is ${ctx.run.state} and work order ${ctx.order.id} is ${ctx.order.state}; only a running attempt has a live context`,
          'STALE_RUN',
        );
      }
      if (ctx.order.scopeVersion !== ctx.issue.scopeVersion) {
        throw new ApiError(
          409,
          `Scope version mismatch for issue ${ctx.issue.key}: work order approved at ${ctx.order.scopeVersion}, current scope is ${ctx.issue.scopeVersion}`,
          'SCOPE_CHANGED',
        );
      }
      const at = now();
      if (isExpiredByClock(ctx.run, at)) {
        // Reads only compute effective expiry: refuse stale without
        // committing the expiry transition (acquisition reap and the
        // fenced writes own that).
        throw new ApiError(
          409,
          `Run ${ctx.run.id} expired at its deadline; the context is no longer live`,
          'STALE_RUN',
        );
      }
      // Version shortcut (5B), checked only after the owner, token,
      // fence, scope, and expiry checks above — on both paths. The
      // project lock held since `lockRunContext` makes this read
      // consistent with any decision/progress/comment writer, which
      // takes the same lock first and bumps in its own transaction:
      // an equal version here truly means nothing context-visible has
      // committed since the caller read it. Older or future versions
      // fall through to the full refresh below.
      if (sinceVersion !== undefined && sinceVersion === ctx.issue.contextVersion) {
        return { unchanged: true, contextVersion: ctx.issue.contextVersion };
      }
      const built = await buildWorkContext(tx, ctx.order.id, ctx.run.id);
      return {
        ...built.work,
        family: built.family,
        decisions: built.decisions,
        order: built.order,
        guidance: built.guidance,
        handoff: built.handoff,
        knownGoodCommits: built.knownGoodCommits,
        dependencies: built.dependencies,
        pullRequests: built.pullRequests,
        issueDecisions: built.issueDecisions,
        omittedHistory: built.omittedHistory,
        attachments: built.attachments,
      };
    });
  }

  async function waitForWork(
    owner: RunOwner,
    rawInput: WaitForWorkRequest,
  ): Promise<WaitForWorkResponse> {
    if (!waitEnabled) {
      throw new ApiError(
        409,
        'wait_for_work is not enabled on this server; fall back to polling claim_next_issue',
        'UNSUPPORTED_PROTOCOL',
      );
    }
    const normalized = normalizeTokenOwner(owner);
    const parsed = waitForWorkRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    }
    const input = parsed.data;
    // Same agent/token usability gate as acquisition: the token owner
    // derives from the bearer credential, never from the payload, and
    // only this agent's visible (allowlisted, non-legacy) projects are
    // ever compared or returned.
    const agent = await loadAgentUsable(db, input.agentId, normalized);
    let visibleIds = agent.allowedProjectIds;
    if (input.projectKey !== undefined) {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.keyPrefix, input.projectKey.toUpperCase()))
        .limit(1);
      if (!project) {
        throw new ApiError(404, `Project ${input.projectKey.toUpperCase()} not found`, 'NOT_ELIGIBLE');
      }
      visibleIds = visibleIds.includes(project.id) ? [project.id] : [];
    }
    const pendingKey = `${normalized.ownerKey}:${agent.id}`;
    if (pendingWaits.has(pendingKey)) {
      throw new ApiError(
        409,
        `Agent ${agent.id} already has a pending wait_for_work; one pending wait per idle runner — wait for it to return before waiting again`,
        'NOT_ELIGIBLE',
      );
    }
    pendingWaits.set(pendingKey, Date.now());
    try {
      const afterRevision = input.afterRevision ?? {};
      const timeoutMs = capWaitTimeoutMs(input.timeoutMs);
      // Wall clock on purpose: the deadline and the due-retry crossing
      // compare against DB timestamps written by the real clock, and
      // no transaction is held across the poll loop — each snapshot
      // is its own short read, so writers never block on a waiter.
      const waitStart = new Date();
      const deadlineMs = waitStart.getTime() + timeoutMs;
      for (;;) {
        const at = new Date();
        const revision: Record<string, number> = {};
        if (visibleIds.length > 0) {
          const rows = await db
            .select({ id: projects.id, queueRevision: projects.queueRevision })
            .from(projects)
            .where(
              and(
                inArray(projects.id, visibleIds),
                sql`${projects.executionMode}::text <> 'legacy'`,
              ),
            );
          for (const row of rows) revision[String(row.id)] = row.queueRevision;
        }
        const changedByRevision = Object.entries(revision).some(([projectId, rev]) => {
          const after = afterRevision[projectId];
          // A missing key means "never seen": any bumped revision is a
          // change; an untouched 0 is not.
          return after === undefined ? rev > 0 : rev !== after;
        });
        if (changedByRevision) return { revision, changed: true };
        // Due retries re-evaluate even without a revision bump: a
        // retry_wait instant that crosses into due during this wait
        // is a hint to re-enter acquisition at that moment.
        let retryDue = false;
        if (visibleIds.length > 0) {
          const [dueRow] = await db
            .select({ value: sql<number>`count(*)::int` })
            .from(workOrders)
            .innerJoin(issues, eq(workOrders.issueId, issues.id))
            .where(
              and(
                inArray(issues.projectId, visibleIds),
                sql`${workOrders.state}::text = 'retry_wait'`,
                sql`${workOrders.retryAt} > ${waitStart}`,
                sql`${workOrders.retryAt} <= ${at}`,
              ),
            )
            .limit(1);
          retryDue = (dueRow?.value ?? 0) > 0;
        }
        if (retryDue) return { revision, changed: true };
        const remainingMs = deadlineMs - at.getTime();
        // Shutdown returns the same unchanged hint a timeout would, so the
        // runner re-enters acquisition instead of seeing a dropped call.
        if (waitForWorkReleased || remainingMs <= 0) return { revision, changed: false };
        await sleepForWait(Math.min(waitPollIntervalMs, remainingMs));
      }
    } finally {
      pendingWaits.delete(pendingKey);
    }
  }

  return { acquire, getWorkContext, waitForWork };
}

// Re-exported for callers that only import the queue factory.
export type { RunOwner };
