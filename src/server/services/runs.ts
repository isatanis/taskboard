import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agentRuns, apiTokens, comments, followupCaptures, issueLinks, issueQuestions, issueRepositories, issues, reviewRequests, workEvents, workOrders } from '../db/schema.js';
import { ApiError, firstIssueMessage } from '../lib/errors.js';
import type { AgentTokenActor } from '../lib/attribution.js';
import { insertIssueQuestionRow, type IssueQuestionRow } from '../lib/questions.js';
import { retryDelayMs } from '../lib/retryPolicy.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import {
  createAutomationRunContext,
  createAutomationsService,
  type AutomationsService,
} from './automations.js';
import { insertIssueTx } from './issues.js';
import { isStepKind } from '../lib/issueSteps.js';
import { autoQueueIssueTx } from './autoQueue.js';
import { assertNotContainer } from './issueLinks.js';
import { findFollowupDuplicate, findSameRunEquivalentCapture } from './followupMatch.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import { insertWorkEvent, runUsageColumns } from './workEvents.js';
import {
  askRunQuestionRequestSchema,
  createFollowupRequestSchema,
  observedUsageSchema,
  releaseRunRequestSchema,
  reportProgressRequestSchema,
  runRefSchema,
  type AskRunQuestionRequest,
  type FollowupResponse,
  type HeartbeatRunResponse,
  type ObservedUsage,
  type Owner,
  type ProgressRunResponse,
  type ReleaseReason,
  type ReleaseRunResponse,
  type RunRef,
  type WorkOrderState,
} from '../../shared/contracts.js';

export type RunRow = typeof agentRuns.$inferSelect;
export type WorkOrderRow = typeof workOrders.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type { IssueQuestionRow };

/** Lease length granted by acquisition and each heartbeat (15 minutes). */
export const RUN_LEASE_MS = 15 * 60_000;
/** Small-batch bound for server-driven expiry reconciliation. */
export const EXPIRE_BATCH_LIMIT = 25;

/**
 * Server-side token owner for run operations. Accepts the CONTRACT
 * `Owner` object (`{ tokenId, tokenName }` from the authenticated
 * context) or the 2B `token:<id>` owner key; the fencing decision is
 * always made against `run.ownerTokenId` in the database, never against
 * any owner value a client payload could supply.
 */
export type RunOwner = Owner | string;

export interface NormalizedTokenOwner {
  tokenId: number;
  tokenName: string | null;
  ownerKey: string;
}

export function normalizeTokenOwner(owner: RunOwner): NormalizedTokenOwner {
  if (typeof owner === 'string') {
    const match = /^token:([1-9][0-9]*)$/.exec(owner);
    if (match) {
      const tokenId = Number(match[1]);
      return { tokenId, tokenName: null, ownerKey: `token:${tokenId}` };
    }
    if (owner.startsWith('user:')) {
      throw new ApiError(403, 'Managed run operations require a token owner, not a user owner', 'NOT_OWNER');
    }
    throw new ApiError(400, 'Owner key must be token:<id>', 'INVALID_RESULT');
  }
  if (
    owner === null ||
    typeof owner !== 'object' ||
    !Number.isInteger(owner.tokenId) ||
    owner.tokenId < 1
  ) {
    throw new ApiError(400, 'Token owner must carry a positive tokenId', 'INVALID_RESULT');
  }
  const tokenName =
    typeof owner.tokenName === 'string' && owner.tokenName.trim().length > 0
      ? owner.tokenName
      : null;
  return { tokenId: owner.tokenId, tokenName, ownerKey: `token:${owner.tokenId}` };
}

export interface RunsServiceDeps {
  now?: () => Date;
  automations?: AutomationsService;
}

export interface RunsService {
  heartbeat(owner: RunOwner, ref: RunRef): Promise<HeartbeatRunResponse>;
  progress(owner: RunOwner, ref: RunRef, summary: string): Promise<ProgressRunResponse>;
  release(
    owner: RunOwner,
    ref: RunRef,
    reason: ReleaseReason,
    retryable: boolean,
    usage?: ObservedUsage,
  ): Promise<ReleaseRunResponse>;
  /**
   * Run-bound structured question (2D): only the fenced live run owner
   * may ask. Records the question against the originating run with the
   * bounded handoff, ends the attempt as `waiting_answer`, parks the
   * order in `waiting_answer` and blocks the issue — atomically.
   */
  ask(owner: RunOwner, ref: RunRef, input: AskRunQuestionRequest): Promise<IssueQuestionRow>;
  /**
   * Capture a follow-up from a live attempt (5C): only the fenced run
   * owner may propose one. A likely duplicate of an open or recently
   * closed issue in the same project is merged as one agent comment on
   * that issue; otherwise this creates an unassigned backlog issue
   * (normal counter, repositories defaulting to the approved scope and
   * never extending it) linked `related_to` the source — never a
   * sub-issue, `blocks` edge, approval, or closing reference.
   * Receipt-replayed by request UUID; stale, cancelled, waiting, or
   * otherwise non-running attempts are refused. The recorded
   * `issue_created` hook fires once after a create; a merge fires the
   * `agent_comment` hook instead.
   */
  createFollowup(
    owner: RunOwner,
    ref: RunRef,
    input: { title: string; descriptionMd: string; repositoryIds?: number[] },
  ): Promise<FollowupResponse>;
  expireDue(projectId: number, limit?: number): Promise<number>;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export interface LockedRunContext {
  issue: IssueRow;
  order: WorkOrderRow;
  run: RunRow;
}

function parseRef(ref: RunRef): RunRef {
  const parsed = runRefSchema.safeParse(ref);
  if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
  return parsed.data;
}

/** Follow-ups from a review or QA run attach to the source issue, not the step. */
async function loadFollowupAnchor(
  executor: Pick<Db, 'select'>,
  issue: Pick<IssueRow, 'id' | 'key' | 'kind' | 'sourceIssueId'>,
): Promise<{ id: number; key: string }> {
  if (issue.sourceIssueId !== null && isStepKind(issue.kind)) {
    const [source] = await executor
      .select({ id: issues.id, key: issues.key })
      .from(issues)
      .where(eq(issues.id, issue.sourceIssueId))
      .limit(1);
    if (source) return source;
  }
  return { id: issue.id, key: issue.key };
}

async function loadIssueRepositoryIds(
  executor: Pick<Db, 'select'>,
  issueId: number,
): Promise<number[]> {
  const repoRows = await executor
    .select({ repositoryId: issueRepositories.repositoryId })
    .from(issueRepositories)
    .where(eq(issueRepositories.issueId, issueId))
    .orderBy(asc(issueRepositories.repositoryId));
  return repoRows.map((row) => row.repositoryId);
}

async function ensureRelatedLink(
  executor: Executor,
  leftId: number,
  rightId: number,
): Promise<{ id: number }> {
  const sourceId = Math.min(leftId, rightId);
  const targetId = Math.max(leftId, rightId);
  const [existing] = await executor
    .select({ id: issueLinks.id })
    .from(issueLinks)
    .where(
      and(
        eq(issueLinks.kind, 'related_to'),
        eq(issueLinks.sourceId, sourceId),
        eq(issueLinks.targetId, targetId),
      ),
    )
    .limit(1);
  if (existing) return existing;
  const [link] = await executor
    .insert(issueLinks)
    .values({ sourceId, targetId, kind: 'related_to' })
    .returning({ id: issueLinks.id });
  return link;
}

async function followupResponseForIssue(
  executor: Pick<Db, 'select'>,
  issue: Pick<IssueRow, 'id' | 'key' | 'title' | 'status' | 'projectId'>,
  source: { id: number; key: string },
  linkId: number,
  outcome: FollowupResponse['outcome'],
): Promise<FollowupResponse> {
  return {
    issueId: issue.id,
    key: issue.key,
    title: issue.title,
    status: issue.status,
    projectId: issue.projectId,
    sourceIssueId: source.id,
    sourceKey: source.key,
    linkId,
    repositoryIds: await loadIssueRepositoryIds(executor, issue.id),
    outcome,
  };
}

function mergeCommentBody(sourceKey: string, title: string, descriptionMd: string): string {
  const description = descriptionMd.trim() === '' ? '_No description._' : descriptionMd;
  return `Follow-up from ${sourceKey} matches this issue.\n\n**${title}**\n\n${description}`;
}

function implementTimelineBody(
  outcome: FollowupResponse['outcome'],
  key: string,
  title: string,
): string {
  return outcome === 'merged'
    ? `Merged follow-up into ${key}: ${title}`
    : `Created follow-up ${key}: ${title}`;
}

/**
 * Validate optional terminal usage (6B) at the boundary. Usage is
 * self-reported and unverified (shape/ranges only; the claimed
 * measurement source is taken as declared): a malformed payload is
 * refused as invalid input, but valid usage (or its absence) never
 * influences the terminal outcome the caller otherwise gets.
 */
function parseUsage(usage: ObservedUsage | undefined): ObservedUsage | undefined {
  if (usage === undefined) return undefined;
  const parsed = observedUsageSchema.safeParse(usage);
  if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
  return parsed.data;
}

/**
 * Lock a run's project → issue → order → run chain (CONTRACT order; the
 * caller holds no other managed locks). The peeks only locate ids; every
 * decision is re-read under lock. These project-first paths must never
 * take the agent lock — that is what keeps acquisition's documented
 * agent-before-project exception (see workQueue.ts) deadlock-free.
 * The one implicit agents-row touch allowed here is FK FOR KEY SHARE
 * (e.g. recording a review verdict's reviewer_agent_id): it is
 * compatible with the acquirer's FOR NO KEY UPDATE agent lock by
 * design (Fix B I2), unlike an explicit FOR UPDATE lock.
 */
export async function lockRunContext(executor: Executor, runId: number): Promise<LockedRunContext> {
  const [peek] = await executor
    .select({ orderId: agentRuns.orderId, issueId: agentRuns.issueId })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!peek) throw new ApiError(404, `Run ${runId} not found`, 'STALE_RUN');
  const [issuePeek] = await executor
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(eq(issues.id, peek.issueId))
    .limit(1);
  if (!issuePeek) throw new ApiError(404, `Issue ${peek.issueId} not found`, 'STALE_RUN');
  await lockProjectRow(executor, issuePeek.projectId);
  const [orderPeek] = await executor
    .select({ kind: workOrders.kind })
    .from(workOrders)
    .where(eq(workOrders.id, peek.orderId))
    .limit(1);
  // Review submission mutates the source order. Lock the source issue
  // before the review issue so this path matches owner revise/cancel.
  if (orderPeek?.kind === 'review') {
    const [binding] = await executor
      .select({
        sourceIssueId: reviewRequests.sourceIssueId,
        sourceOrderId: reviewRequests.sourceOrderId,
      })
      .from(reviewRequests)
      .where(eq(reviewRequests.reviewOrderId, peek.orderId))
      .limit(1);
    if (binding && binding.sourceIssueId !== peek.issueId) {
      await lockIssueRow(executor, binding.sourceIssueId);
      await executor
        .select({ id: workOrders.id })
        .from(workOrders)
        .where(eq(workOrders.id, binding.sourceOrderId))
        .for('update')
        .limit(1);
    }
  }
  const issue = await lockIssueRow(executor, peek.issueId);
  const [order] = await executor
    .select()
    .from(workOrders)
    .where(eq(workOrders.id, peek.orderId))
    .for('update')
    .limit(1);
  if (!order) throw new ApiError(404, `Work order ${peek.orderId} not found`, 'STALE_RUN');
  const [run] = await executor
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .for('update')
    .limit(1);
  if (!run) throw new ApiError(404, `Run ${runId} not found`, 'STALE_RUN');
  return { issue, order, run };
}

export async function assertTokenLive(executor: Executor, tokenId: number): Promise<void> {
  const [token] = await executor
    .select({ revokedAt: apiTokens.revokedAt })
    .from(apiTokens)
    .where(eq(apiTokens.id, tokenId))
    .limit(1);
  if (!token || token.revokedAt !== null) {
    throw new ApiError(403, 'Token has been revoked; run operations are refused', 'NOT_OWNER');
  }
}

/**
 * Fencing checks shared by heartbeat, progress and release: the caller
 * must be the token that owns the run, the run must still be the
 * order's current running attempt at the approved scope. A stale owner
 * is refused (403) even against a terminal run; a terminal run's owner
 * is refused with a conflict (409). A revoked token does nothing at
 * all — renewal, progress and release are all refused; lease expiry
 * (acquisition reap / `expireDue`) is what frees its work. Clock expiry
 * is decided by callers because heartbeat/progress must commit the
 * expiry transition before refusing.
 */
export async function assertRunFence(
  executor: Executor,
  ctx: LockedRunContext,
  owner: NormalizedTokenOwner,
): Promise<void> {
  if (ctx.run.ownerTokenId !== owner.tokenId) {
    throw new ApiError(403, `Run ${ctx.run.id} is owned by a different token`, 'NOT_OWNER');
  }
  await assertTokenLive(executor, owner.tokenId);
  if (ctx.order.state !== 'running' || ctx.run.state !== 'running') {
    throw new ApiError(
      409,
      `Run ${ctx.run.id} is ${ctx.run.state} and work order ${ctx.order.id} is ${ctx.order.state}; only a running attempt can be fenced by its owner`,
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
}

export function isExpiredByClock(run: Pick<RunRow, 'expiresAt'>, at: Date): boolean {
  return run.expiresAt !== null && at.getTime() >= run.expiresAt.getTime();
}

interface TerminalOutcomeOptions {
  /** Consecutive-failure count to store on the order. */
  failureCount: number;
  retryable: boolean;
  holdReason: string;
  /** Re-queue after this delay whatever the failure count says. */
  requeueAfterMs?: number;
  actor: { kind: 'agent' | 'user' | null; token?: { tokenId: number; tokenName: string } };
  payloadExtra: Record<string, unknown>;
}

const USAGE_LIMIT_REQUEUE_MS = 60_000;
/**
 * This many `usage_limit` releases in a row hold the order: with the runner's
 * backoff that is over a day, or the output was misread as a limit.
 */
export const MAX_CONSECUTIVE_USAGE_LIMITS = 12;

/** True when the order's last runs since any human retry were all `usage_limit`. */
async function usageLimitExhausted(executor: Executor, orderId: number): Promise<boolean> {
  const [retried] = await executor
    .select({ at: workEvents.at })
    .from(workEvents)
    .where(and(eq(workEvents.orderId, orderId), eq(workEvents.kind, 'order_retried')))
    .orderBy(desc(workEvents.id))
    .limit(1);
  const recent = await executor
    .select({ failureCode: agentRuns.failureCode })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orderId, orderId),
        retried ? gt(agentRuns.startedAt, retried.at) : undefined,
      ),
    )
    .orderBy(desc(agentRuns.attempt))
    .limit(MAX_CONSECUTIVE_USAGE_LIMITS);
  return (
    recent.length === MAX_CONSECUTIVE_USAGE_LIMITS &&
    recent.every((run) => run.failureCode === 'usage_limit')
  );
}

/**
 * Move a finished attempt's order to retry_wait (backoff from the new
 * failure count) or held, and project the issue to todo+agent or
 * blocked. The caller holds project/issue/order/run locks and has
 * already terminated the run row, so the failure is counted once.
 */
async function applyTerminalOutcome(
  executor: Executor,
  ctx: LockedRunContext,
  at: Date,
  opts: TerminalOutcomeOptions,
): Promise<WorkOrderRow> {
  const maxAttempts = ctx.order.snapshot.maxAttempts ?? 3;
  const delay =
    opts.requeueAfterMs ??
    (opts.retryable ? retryDelayMs(opts.failureCount, maxAttempts) : null);
  if (delay !== null) {
    const [updated] = await executor
      .update(workOrders)
      .set({
        state: 'retry_wait',
        consecutiveFailures: opts.failureCount,
        retryAt: new Date(at.getTime() + delay),
        holdReason: null,
      })
      .where(eq(workOrders.id, ctx.order.id))
      .returning();
    await transitionIssue(executor, ctx.issue, {
      actor: opts.actor,
      cause: 'work_order',
      toStatus: 'todo',
      toAssigneeKind: 'agent',
      at,
      statusPayloadExtra: { workOrderId: ctx.order.id, ...opts.payloadExtra },
    });
    return updated;
  }
  const [updated] = await executor
    .update(workOrders)
    .set({
      state: 'held',
      consecutiveFailures: opts.failureCount,
      retryAt: null,
      holdReason: opts.holdReason,
    })
    .where(eq(workOrders.id, ctx.order.id))
    .returning();
  await transitionIssue(executor, ctx.issue, {
    actor: opts.actor,
    cause: 'work_order',
    toStatus: 'blocked',
    at,
    statusPayloadExtra: { workOrderId: ctx.order.id, ...opts.payloadExtra },
  });
  return updated;
}

/** Server-driven expiry of one locked running attempt. Returns the order state. */
export async function applyExpiry(
  executor: Executor,
  ctx: LockedRunContext,
  at: Date,
): Promise<WorkOrderState> {
  await executor
    .update(agentRuns)
    .set({ state: 'expired', finishedAt: at, failureCode: 'expired' })
    .where(eq(agentRuns.id, ctx.run.id));
  const updated = await applyTerminalOutcome(executor, ctx, at, {
    failureCount: ctx.order.consecutiveFailures + 1,
    retryable: true,
    holdReason: 'expired',
    actor: { kind: null },
    payloadExtra: { managedExpire: true, runId: ctx.run.id },
  });
  await insertWorkEvent(executor, {
    issueId: ctx.issue.id,
    orderId: ctx.order.id,
    runId: ctx.run.id,
    kind: 'run_expired',
    at,
    actorKind: 'system',
    reason: 'expired',
    fromState: 'running',
    toState: updated.state,
  });
  return updated.state;
}

/**
 * Reap due runs of one project in a bounded batch (at most
 * {@link EXPIRE_BATCH_LIMIT}). Takes the project lock first, reads the
 * authoritative clock after locking, then locks issues in ascending id
 * order. Shared by the operator mutation and acquisition pre-reap.
 */
export async function expireDueRuns(
  db: Db,
  projectId: number,
  limit: number,
  now: () => Date,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ApiError(400, 'Expiry limit must be a positive integer', 'INVALID_RESULT');
  }
  const effectiveLimit = Math.min(limit, EXPIRE_BATCH_LIMIT);
  return db.transaction(async (tx) => {
    await lockProjectRow(tx, projectId);
    const at = now();
    const due = await tx
      .select({ runId: agentRuns.id, issueId: agentRuns.issueId, orderId: agentRuns.orderId })
      .from(agentRuns)
      .innerJoin(issues, eq(agentRuns.issueId, issues.id))
      .where(
        and(
          eq(issues.projectId, projectId),
          eq(agentRuns.state, 'running'),
          sql`${agentRuns.expiresAt} is not null and ${agentRuns.expiresAt} <= ${at}`,
        ),
      )
      .orderBy(asc(agentRuns.expiresAt), asc(agentRuns.id))
      .limit(effectiveLimit);
    const ordered = [...due].sort((a, b) => a.issueId - b.issueId || a.runId - b.runId);
    let expired = 0;
    for (const row of ordered) {
      const issue = await lockIssueRow(tx, row.issueId);
      const [order] = await tx
        .select()
        .from(workOrders)
        .where(eq(workOrders.id, row.orderId))
        .for('update')
        .limit(1);
      if (!order) continue;
      const [run] = await tx
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.id, row.runId))
        .for('update')
        .limit(1);
      if (!run || run.state !== 'running' || !isExpiredByClock(run, at)) continue;
      await applyExpiry(tx, { issue, order, run }, at);
      expired += 1;
    }
    return expired;
  });
}

export function createRunsService(db: Db, deps?: RunsServiceDeps): RunsService {
  const now = deps?.now ?? (() => new Date());
  const automations = deps?.automations ?? createAutomationsService(db);

  async function heartbeat(owner: RunOwner, ref: RunRef): Promise<HeartbeatRunResponse> {
    const parsedRef = parseRef(ref);
    const normalized = normalizeTokenOwner(owner);
    // Receipt-wrapped so a retried request UUID returns the recorded
    // deadline without re-extending. The expiry-commits-before-refusal
    // path is preserved by returning an internal `expired` outcome from
    // the transaction (committing the expiry + receipt) and throwing
    // only after `withReceipt` returns; a replay of that UUID reads back
    // the `run_expired:<id>` reference and refuses the same way, so the
    // expiry is still counted exactly once.
    type HeartbeatOutcome = HeartbeatRunResponse | { expired: true };
    const outcome = await withReceipt<HeartbeatOutcome>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'heartbeat_run',
        requestId: parsedRef.requestId,
        input: { runId: parsedRef.runId },
      },
      async (tx) => {
        const ctx = await lockRunContext(tx, parsedRef.runId);
        const at = now();
        await assertRunFence(tx, ctx, normalized);
        if (isExpiredByClock(ctx.run, at)) {
          await applyExpiry(tx, ctx, at);
          return { resultRef: `run_expired:${ctx.run.id}`, value: { expired: true as const } };
        }
        const expiresAt = new Date(at.getTime() + RUN_LEASE_MS);
        await tx
          .update(agentRuns)
          .set({ heartbeatAt: at, expiresAt })
          .where(eq(agentRuns.id, ctx.run.id));
        return {
          resultRef: `agent_run:${ctx.run.id}`,
          value: {
            expiresAt: expiresAt.toISOString(),
            contextVersion: ctx.issue.contextVersion,
          },
        };
      },
      async (executor: ReceiptExecutor, resultRef: string) => {
        if (resultRef.startsWith('run_expired:')) return { expired: true as const };
        const match = /^agent_run:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a run reference`);
        const [run] = await executor
          .select({ expiresAt: agentRuns.expiresAt, issueId: agentRuns.issueId })
          .from(agentRuns)
          .where(eq(agentRuns.id, Number(match[1])))
          .limit(1);
        if (!run || run.expiresAt === null) {
          throw new ApiError(409, 'Recorded run no longer exists', 'STALE_RUN');
        }
        const [issue] = await executor
          .select({ contextVersion: issues.contextVersion })
          .from(issues)
          .where(eq(issues.id, run.issueId))
          .limit(1);
        if (!issue) throw new ApiError(409, 'Recorded run no longer exists', 'STALE_RUN');
        return {
          expiresAt: run.expiresAt.toISOString(),
          contextVersion: issue.contextVersion,
        };
      },
    );
    if ('expired' in outcome.value) {
      throw new ApiError(
        409,
        `Run ${parsedRef.runId} expired at its deadline; the lease can no longer be renewed`,
        'STALE_RUN',
      );
    }
    return outcome.value;
  }

  async function progress(
    owner: RunOwner,
    ref: RunRef,
    summary: string,
  ): Promise<ProgressRunResponse> {
    const parsedRef = parseRef(ref);
    const parsedSummary = reportProgressRequestSchema.safeParse({ summary });
    if (!parsedSummary.success) throw new ApiError(400, firstIssueMessage(parsedSummary.error), 'INVALID_RESULT');
    const normalized = normalizeTokenOwner(owner);
    // Receipt-wrapped like heartbeat: a retried UUID replays the
    // recorded result without bumping `contextVersion` a second time,
    // while the past-deadline path still commits the expiry (recorded
    // as `run_expired:<id>`) before the caller-facing refusal.
    type ProgressOutcome = ProgressRunResponse | { expired: true };
    const outcome = await withReceipt<ProgressOutcome>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'report_progress',
        requestId: parsedRef.requestId,
        input: { runId: parsedRef.runId, summary: parsedSummary.data.summary },
      },
      async (tx) => {
        const ctx = await lockRunContext(tx, parsedRef.runId);
        const at = now();
        await assertRunFence(tx, ctx, normalized);
        if (isExpiredByClock(ctx.run, at)) {
          await applyExpiry(tx, ctx, at);
          return { resultRef: `run_expired:${ctx.run.id}`, value: { expired: true as const } };
        }
        await tx
          .update(agentRuns)
          .set({ progressMd: parsedSummary.data.summary, heartbeatAt: at })
          .where(eq(agentRuns.id, ctx.run.id));
        // Progress is context-visible; heartbeat alone never advances it.
        const contextVersion = await bumpContext(tx, ctx.issue.id);
        return { resultRef: `agent_run:${ctx.run.id}`, value: { contextVersion } };
      },
      async (executor: ReceiptExecutor, resultRef: string) => {
        if (resultRef.startsWith('run_expired:')) return { expired: true as const };
        const match = /^agent_run:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a run reference`);
        const [run] = await executor
          .select({ issueId: agentRuns.issueId })
          .from(agentRuns)
          .where(eq(agentRuns.id, Number(match[1])))
          .limit(1);
        if (!run) throw new ApiError(409, 'Recorded run no longer exists', 'STALE_RUN');
        const [issue] = await executor
          .select({ contextVersion: issues.contextVersion })
          .from(issues)
          .where(eq(issues.id, run.issueId))
          .limit(1);
        if (!issue) throw new ApiError(409, 'Recorded run no longer exists', 'STALE_RUN');
        return { contextVersion: issue.contextVersion };
      },
    );
    if ('expired' in outcome.value) {
      throw new ApiError(
        409,
        `Run ${parsedRef.runId} expired at its deadline; progress can no longer be recorded`,
        'STALE_RUN',
      );
    }
    return outcome.value;
  }

  async function release(
    owner: RunOwner,
    ref: RunRef,
    reason: ReleaseReason,
    retryable: boolean,
    usage?: ObservedUsage,
  ): Promise<ReleaseRunResponse> {
    const parsedRef = parseRef(ref);
    const parsedUsage = parseUsage(usage);
    const parsed = releaseRunRequestSchema.safeParse({ reason, retryable, usage: parsedUsage });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    const normalized = normalizeTokenOwner(owner);
    const actor = normalized.tokenName
      ? { kind: 'agent' as const, token: { tokenId: normalized.tokenId, tokenName: normalized.tokenName } }
      : { kind: 'agent' as const };

    // Server-side clamp: `invalid_result`, `workspace_uncertain` and
    // `deploy_not_observed` are nonretryable failures regardless of the caller's `retryable`
    // flag (same pattern as `voluntary` below) — the caller can report
    // what happened, never whether the work may be retried. The receipt
    // digest still pins the caller's raw input.
    const effectiveRetryable =
      parsed.data.retryable &&
      parsed.data.reason !== 'invalid_result' &&
      parsed.data.reason !== 'workspace_uncertain' &&
      parsed.data.reason !== 'deploy_not_observed';
    const outcome = await withReceipt<ReleaseRunResponse>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'release_run',
        requestId: parsedRef.requestId,
        input: {
          runId: parsedRef.runId,
          reason: parsed.data.reason,
          retryable: parsed.data.retryable,
          // Omitted when absent so receipts recorded before 6B keep
          // digest-matching on replay.
          ...(parsedUsage ? { usage: parsedUsage } : {}),
        },
      },
      async (tx) => {
        const ctx = await lockRunContext(tx, parsedRef.runId);
        const at = now();
        // A revoked token does nothing: release also requires a live
        // token (lease expiry frees the work instead).
        await assertRunFence(tx, ctx, normalized);
        if (isExpiredByClock(ctx.run, at)) {
          // Expiry wins at/past the deadline: the attempt ends as expired
          // exactly once and the receipt records that outcome.
          const orderState = await applyExpiry(tx, ctx, at);
          return { resultRef: `agent_run:${ctx.run.id}`, value: { orderState } };
        }
        if (parsed.data.reason === 'usage_limit') {
          // The account is limited, not the work: the attempt is not a
          // failure, and another agent may take the order.
          await tx
            .update(agentRuns)
            .set({ ...runUsageColumns(parsedUsage), state: 'released', finishedAt: at, failureCode: parsed.data.reason })
            .where(eq(agentRuns.id, ctx.run.id));
          const exhausted = await usageLimitExhausted(tx, ctx.order.id);
          const updated = await applyTerminalOutcome(tx, ctx, at, {
            failureCount: ctx.order.consecutiveFailures,
            retryable: !exhausted,
            ...(exhausted ? {} : { requeueAfterMs: USAGE_LIMIT_REQUEUE_MS }),
            holdReason: 'usage_limit_repeated',
            actor,
            payloadExtra: {
              managedRelease: true,
              runId: ctx.run.id,
              reason: parsed.data.reason,
              retryable: !exhausted,
            },
          });
          await insertWorkEvent(tx, {
            issueId: ctx.issue.id,
            orderId: ctx.order.id,
            runId: ctx.run.id,
            kind: 'run_released',
            at,
            actorKind: 'agent',
            reason: parsed.data.reason,
            fromState: 'running',
            toState: updated.state,
          });
          return { resultRef: `agent_run:${ctx.run.id}`, value: { orderState: updated.state } };
        }
        if (parsed.data.reason === 'voluntary') {
          await tx
            .update(agentRuns)
            .set({ ...runUsageColumns(parsedUsage), state: 'released', finishedAt: at, failureCode: null })
            .where(eq(agentRuns.id, ctx.run.id));
          const updated = await applyTerminalOutcome(tx, ctx, at, {
            failureCount: ctx.order.consecutiveFailures,
            retryable: false,
            holdReason: 'voluntary',
            actor,
            payloadExtra: {
              managedRelease: true,
              runId: ctx.run.id,
              reason: parsed.data.reason,
              retryable: parsed.data.retryable,
            },
          });
          await insertWorkEvent(tx, {
            issueId: ctx.issue.id,
            orderId: ctx.order.id,
            runId: ctx.run.id,
            kind: 'run_released',
            at,
            actorKind: 'agent',
            reason: parsed.data.reason,
            fromState: 'running',
            toState: updated.state,
          });
          return { resultRef: `agent_run:${ctx.run.id}`, value: { orderState: updated.state } };
        }
        await tx
          .update(agentRuns)
          .set({ ...runUsageColumns(parsedUsage), state: 'failed', finishedAt: at, failureCode: parsed.data.reason })
          .where(eq(agentRuns.id, ctx.run.id));
        const updated = await applyTerminalOutcome(tx, ctx, at, {
          failureCount: ctx.order.consecutiveFailures + 1,
          retryable: effectiveRetryable,
          holdReason: parsed.data.reason,
          actor,
          payloadExtra: {
            managedRelease: true,
            runId: ctx.run.id,
            reason: parsed.data.reason,
            retryable: effectiveRetryable,
          },
        });
        await insertWorkEvent(tx, {
          issueId: ctx.issue.id,
          orderId: ctx.order.id,
          runId: ctx.run.id,
          kind: 'run_failed',
          at,
          actorKind: 'agent',
          reason: parsed.data.reason,
          fromState: 'running',
          toState: updated.state,
        });
        return { resultRef: `agent_run:${ctx.run.id}`, value: { orderState: updated.state } };
      },
      async (executor: ReceiptExecutor, resultRef: string) => {
        const match = /^agent_run:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not a run reference`);
        const [run] = await executor
          .select({ orderId: agentRuns.orderId })
          .from(agentRuns)
          .where(eq(agentRuns.id, Number(match[1])))
          .limit(1);
        if (!run) throw new ApiError(409, 'Recorded run no longer exists', 'STALE_RUN');
        const [order] = await executor
          .select({ state: workOrders.state })
          .from(workOrders)
          .where(eq(workOrders.id, run.orderId))
          .limit(1);
        if (!order) throw new ApiError(409, 'Recorded work order no longer exists', 'STALE_RUN');
        return { orderState: order.state };
      },
    );
    return outcome.value;
  }

  async function ask(
    owner: RunOwner,
    ref: RunRef,
    input: AskRunQuestionRequest,
  ): Promise<IssueQuestionRow> {
    const parsedRef = parseRef(ref);
    const parsed = askRunQuestionRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    const data = parsed.data;
    const normalized = normalizeTokenOwner(owner);
    const actor = normalized.tokenName
      ? { kind: 'agent' as const, token: { tokenId: normalized.tokenId, tokenName: normalized.tokenName } }
      : { kind: 'agent' as const };

    // Receipt-wrapped like release: a retried UUID returns the recorded
    // question with no second effect. The past-deadline path commits the
    // expiry first and refuses the caller only after `withReceipt`
    // returns — recorded as `run_expired:<id>`, exactly as heartbeat and
    // progress do — so the failure is counted exactly once however the
    // transport retries.
    type AskOutcome = IssueQuestionRow | { expired: true };
    const outcome = await withReceipt<AskOutcome>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'ask_question',
        requestId: parsedRef.requestId,
        input: {
          runId: parsedRef.runId,
          questionMd: data.questionMd,
          options: data.options ?? [],
          recommendedDefaultMd: data.recommendedDefaultMd ?? null,
          handoffMd: data.handoffMd,
          ...(data.usage ? { usage: data.usage } : {}),
        },
      },
      async (tx) => {
        const ctx = await lockRunContext(tx, parsedRef.runId);
        const at = now();
        await assertRunFence(tx, ctx, normalized);
        if (isExpiredByClock(ctx.run, at)) {
          await applyExpiry(tx, ctx, at);
          return { resultRef: `run_expired:${ctx.run.id}`, value: { expired: true as const } };
        }

        // One open question per issue (the partial unique index is the
        // backstop; this check names the conflict before inserting).
        const [open] = await tx
          .select({ id: issueQuestions.id })
          .from(issueQuestions)
          .where(
            and(eq(issueQuestions.issueId, ctx.issue.id), eq(issueQuestions.status, 'open')),
          )
          .limit(1);
        if (open) {
          throw new ApiError(409, `Issue ${ctx.issue.key} already has an open question`, 'NOT_ELIGIBLE');
        }

        let inserted: IssueQuestionRow;
        try {
          inserted = await insertIssueQuestionRow(tx, {
            issueId: ctx.issue.id,
            runId: ctx.run.id,
            authorKind: 'agent',
            questionMd: data.questionMd,
            options: data.options ?? [],
            recommendedDefaultMd: data.recommendedDefaultMd ?? null,
          });
        } catch (err) {
          const carrier = (err as { code?: unknown; cause?: { code?: unknown } }) ?? {};
          if (carrier.code === '23505' || carrier.cause?.code === '23505') {
            throw new ApiError(409, `Issue ${ctx.issue.key} already has an open question`, 'NOT_ELIGIBLE');
          }
          throw err;
        }

        // End the attempt and park the order in the same transaction:
        // this run can never write again, and no other attempt can be
        // acquired while the question is open. The handoff stays on the
        // run row as immutable history for the next attempt. Asking is
        // a context-visible decision, so the context version advances;
        // it is not a failure, so `consecutiveFailures` is untouched
        // here (the answer path resets it, per CONTRACT).
        await tx
          .update(agentRuns)
          .set({
            ...runUsageColumns(data.usage),
            state: 'waiting_answer',
            finishedAt: at,
            handoffMd: data.handoffMd,
          })
          .where(eq(agentRuns.id, ctx.run.id));
        await tx
          .update(workOrders)
          .set({ state: 'waiting_answer', retryAt: null, holdReason: null })
          .where(eq(workOrders.id, ctx.order.id));
        await bumpContext(tx, ctx.issue.id);
        await transitionIssue(tx, ctx.issue, {
          actor,
          cause: 'question_block',
          toStatus: 'blocked',
          at,
          statusPayloadExtra: {
            questionId: inserted.id,
            workOrderId: ctx.order.id,
            runId: ctx.run.id,
            managedAsk: true,
          },
        });
        await insertWorkEvent(tx, {
          issueId: ctx.issue.id,
          orderId: ctx.order.id,
          runId: ctx.run.id,
          questionId: inserted.id,
          kind: 'question_opened',
          at,
          actorKind: 'agent',
          fromState: 'running',
          toState: 'waiting_answer',
        });
        return { resultRef: `issue_question:${inserted.id}`, value: inserted };
      },
      async (executor: ReceiptExecutor, resultRef: string) => {
        if (resultRef.startsWith('run_expired:')) return { expired: true as const };
        const match = /^issue_question:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) {
          throw new ApiError(409, `Recorded result "${resultRef}" is not a question reference`);
        }
        const [row] = await executor
          .select()
          .from(issueQuestions)
          .where(eq(issueQuestions.id, Number(match[1])))
          .limit(1);
        if (!row) throw new ApiError(409, 'Recorded question no longer exists', 'STALE_RUN');
        return row;
      },
    );
    if ('expired' in outcome.value) {
      throw new ApiError(
        409,
        `Run ${parsedRef.runId} expired at its deadline; the question was not recorded`,
        'STALE_RUN',
      );
    }
    // Post-commit `question_opened` hook (7D): best effort, exactly
    // once per recorded question — a replay returns above without
    // refiring, and a rule failure never fails the recorded ask.
    if (!outcome.replayed) {
      const question = outcome.value;
      try {
        await automations.runForEvent(
          { type: 'question_opened', issueId: question.issueId, questionId: question.id },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
    return outcome.value;
  }

  async function createFollowup(
    owner: RunOwner,
    ref: RunRef,
    input: { title: string; descriptionMd: string; repositoryIds?: number[] },
  ): Promise<FollowupResponse> {
    const parsedRef = parseRef(ref);
    const parsed = createFollowupRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    const data = parsed.data;
    const normalized = normalizeTokenOwner(owner);
    const actor: AgentTokenActor | undefined = normalized.tokenName
      ? { tokenId: normalized.tokenId, tokenName: normalized.tokenName }
      : undefined;

    // Captured inside the winning transaction for the one post-commit
    // hook; a replay never reaches it. Create fires `issue_created`;
    // merge fires `agent_comment` for the evidence comment.
    let createdIssueId: number | undefined;
    let mergedComment: { issueId: number; commentId: number } | undefined;

    type FollowupOutcome = FollowupResponse | { expired: true };
    const outcome = await withReceipt<FollowupOutcome>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'create_followup',
        requestId: parsedRef.requestId,
        input: {
          runId: parsedRef.runId,
          title: data.title,
          descriptionMd: data.descriptionMd,
          repositoryIds: data.repositoryIds ?? null,
        },
      },
      async (tx) => {
        const ctx = await lockRunContext(tx, parsedRef.runId);
        const at = now();
        await assertRunFence(tx, ctx, normalized);
        if (isExpiredByClock(ctx.run, at)) {
          // Expiry wins at/past the deadline, exactly like ask/submit:
          // commit it once, then refuse after withReceipt returns.
          await applyExpiry(tx, ctx, at);
          return { resultRef: `run_expired:${ctx.run.id}`, value: { expired: true as const } };
        }

        // Defense in depth (gate M-1): link endpoints are never
        // planning containers (5A) — a live run cannot normally sit
        // on one (approval refuses parents), but the follow-up
        // `related_to` edge asserts it under the same lock anyway.
        await assertNotContainer(tx, ctx.issue);

        // Repositories default to the approved scope and can never
        // extend it: an explicit id outside the snapshot is refused
        // before any issue exists.
        const allowed = ctx.order.snapshot.allowedRepositoryIds ?? [];
        const allowedSet = new Set(allowed);
        const requested =
          data.repositoryIds === undefined ? [...allowed] : [...new Set(data.repositoryIds)];
        const outside = requested.filter((id) => !allowedSet.has(id));
        if (outside.length > 0) {
          throw new ApiError(
            400,
            `Follow-up repository id(s) ${outside.join(', ')} are outside the approved scope (${allowed.join(', ') || 'none'}); a follow-up may only reference repositories the current work order already allows`,
            'INVALID_RESULT',
          );
        }

        // Review and QA findings attach to the issue they checked, not the step.
        // The source may already be a planning container (full QA still
        // runs on a parent); refusing here would drop the defect.
        const anchor = await loadFollowupAnchor(tx, ctx.issue);
        const stepIssueId = isStepKind(ctx.issue.kind) ? ctx.issue.id : null;

        const isPlanningContainer = async (issueId: number): Promise<boolean> => {
          const [child] = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.parentId, issueId))
            .limit(1);
          return child !== undefined;
        };

        const recordCapture = async (
          disposition: FollowupResponse['outcome'],
          issueId: number,
          commentId: number | null,
        ): Promise<void> => {
          await tx.insert(followupCaptures).values({
            sourceIssueId: anchor.id,
            stepIssueId,
            runId: ctx.run.id,
            disposition,
            issueId,
            commentId,
            title: data.title,
            descriptionMd: data.descriptionMd,
          });
          if (stepIssueId === null) {
            const [target] = await tx
              .select({ key: issues.key, title: issues.title })
              .from(issues)
              .where(eq(issues.id, issueId))
              .limit(1);
            if (target) {
              await tx.insert(comments).values({
                issueId: anchor.id,
                authorKind: 'system',
                bodyMd: implementTimelineBody(disposition, target.key, data.title),
              });
            }
          }
        };

        const mergeInto = async (
          matchedId: number,
          writeComment: boolean,
        ): Promise<FollowupResponse | null> => {
          const matched = await lockIssueRow(tx, matchedId);
          // A match that became a parent after the scan cannot take a
          // `related_to` link. Create instead of dropping the defect.
          if (await isPlanningContainer(matched.id)) return null;
          const link = await ensureRelatedLink(tx, anchor.id, matched.id);
          let commentId: number | null = null;
          if (writeComment) {
            const [comment] = await tx
              .insert(comments)
              .values({
                issueId: matched.id,
                authorKind: 'agent',
                bodyMd: mergeCommentBody(anchor.key, data.title, data.descriptionMd),
              })
              .returning({ id: comments.id });
            commentId = comment.id;
            mergedComment = { issueId: matched.id, commentId: comment.id };
            await bumpContext(tx, matched.id);
            await recordCapture('merged', matched.id, commentId);
          }
          await bumpContext(tx, ctx.issue.id);
          if (anchor.id !== ctx.issue.id) await bumpContext(tx, anchor.id);
          return followupResponseForIssue(tx, matched, anchor, link.id, 'merged');
        };

        const prior = await findSameRunEquivalentCapture(tx, {
          runId: ctx.run.id,
          title: data.title,
          descriptionMd: data.descriptionMd,
        });
        if (prior) {
          const value = await mergeInto(prior.issueId, false);
          if (value) return { resultRef: `merged:${prior.issueId}`, value };
        }

        const duplicate = await findFollowupDuplicate(tx, {
          projectId: ctx.issue.projectId,
          title: data.title,
          descriptionMd: data.descriptionMd,
          excludeIds: [ctx.issue.id, anchor.id],
          at,
        });
        if (duplicate) {
          const value = await mergeInto(duplicate.id, true);
          if (value) return { resultRef: `merged:${duplicate.id}`, value };
        }

        const followup = await insertIssueTx(
          tx,
          {
            projectId: ctx.issue.projectId,
            title: data.title,
            descriptionMd: data.descriptionMd,
            repositoryIds: requested,
            parent: null,
            assigneeKind: 'unassigned',
          },
          actor,
          'agent',
        );
        await autoQueueIssueTx(tx, followup.id);
        await assertNotContainer(tx, followup);
        const link = await ensureRelatedLink(tx, anchor.id, followup.id);
        // The new related fact renders in the source run's context, so
        // its version advances once in this transaction; the follow-up
        // itself starts at version 1 with no live reader to notify.
        await bumpContext(tx, ctx.issue.id);
        if (anchor.id !== ctx.issue.id) await bumpContext(tx, anchor.id);
        await recordCapture('created', followup.id, null);
        createdIssueId = followup.id;
        const value = await followupResponseForIssue(tx, followup, anchor, link.id, 'created');
        return { resultRef: `issue:${followup.id}`, value };
      },
      async (executor: ReceiptExecutor, resultRef: string): Promise<FollowupOutcome> => {
        if (resultRef.startsWith('run_expired:')) return { expired: true as const };
        const match = /^(issue|merged):([1-9][0-9]*)$/.exec(resultRef);
        if (!match) throw new ApiError(409, `Recorded result "${resultRef}" is not an issue reference`);
        const followupId = Number(match[2]);
        const recordedOutcome = match[1] === 'merged' ? 'merged' : 'created';
        const [followup] = await executor
          .select()
          .from(issues)
          .where(eq(issues.id, followupId))
          .limit(1);
        if (!followup) throw new ApiError(409, 'Recorded follow-up issue no longer exists', 'STALE_RUN');
        const [runRow] = await executor
          .select({ issueId: agentRuns.issueId })
          .from(agentRuns)
          .where(eq(agentRuns.id, parsedRef.runId))
          .limit(1);
        if (!runRow) throw new ApiError(409, 'Recorded run no longer exists', 'STALE_RUN');
        const [runIssue] = await executor
          .select({
            id: issues.id,
            key: issues.key,
            kind: issues.kind,
            sourceIssueId: issues.sourceIssueId,
          })
          .from(issues)
          .where(eq(issues.id, runRow.issueId))
          .limit(1);
        if (!runIssue) throw new ApiError(409, 'Recorded source issue no longer exists', 'STALE_RUN');
        const source = await loadFollowupAnchor(executor, runIssue);
        const [link] = await executor
          .select({ id: issueLinks.id })
          .from(issueLinks)
          .where(
            and(
              eq(issueLinks.kind, 'related_to'),
              eq(issueLinks.sourceId, Math.min(source.id, followupId)),
              eq(issueLinks.targetId, Math.max(source.id, followupId)),
            ),
          )
          .limit(1);
        if (!link) throw new ApiError(409, 'Recorded follow-up link no longer exists', 'STALE_RUN');
        return followupResponseForIssue(executor, followup, source, link.id, recordedOutcome);
      },
    );
    if ('expired' in outcome.value) {
      throw new ApiError(
        409,
        `Run ${parsedRef.runId} expired at its deadline; the follow-up was not created`,
        'STALE_RUN',
      );
    }
    if (!outcome.replayed && createdIssueId !== undefined) {
      try {
        await automations.runForEvent(
          { type: 'issue_created', issueId: createdIssueId },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
    if (!outcome.replayed && mergedComment !== undefined) {
      try {
        await automations.runForEvent(
          {
            type: 'agent_comment',
            issueId: mergedComment.issueId,
            commentId: mergedComment.commentId,
          },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }
    return outcome.value;
  }

  async function expireDue(projectId: number, limit = EXPIRE_BATCH_LIMIT): Promise<number> {
    if (!Number.isInteger(projectId) || projectId < 1) {
      throw new ApiError(400, 'Project id must be a positive integer', 'INVALID_RESULT');
    }
    return expireDueRuns(db, projectId, limit, now);
  }

  return { heartbeat, progress, release, ask, createFollowup, expireDue };
}
