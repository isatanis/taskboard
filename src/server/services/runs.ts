import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agentRuns, apiTokens, issueQuestions, issues, workOrders } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { insertIssueQuestionRow, type IssueQuestionRow } from '../lib/questions.js';
import { retryDelayMs } from '../lib/retryPolicy.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import {
  askRunQuestionRequestSchema,
  releaseRunRequestSchema,
  reportProgressRequestSchema,
  runRefSchema,
  type AskRunQuestionRequest,
  type HeartbeatRunResponse,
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
}

export interface RunsService {
  heartbeat(owner: RunOwner, ref: RunRef): Promise<HeartbeatRunResponse>;
  progress(owner: RunOwner, ref: RunRef, summary: string): Promise<ProgressRunResponse>;
  release(
    owner: RunOwner,
    ref: RunRef,
    reason: ReleaseReason,
    retryable: boolean,
  ): Promise<ReleaseRunResponse>;
  /**
   * Run-bound structured question (2D): only the fenced live run owner
   * may ask. Records the question against the originating run with the
   * bounded handoff, ends the attempt as `waiting_answer`, parks the
   * order in `waiting_answer` and blocks the issue — atomically.
   */
  ask(owner: RunOwner, ref: RunRef, input: AskRunQuestionRequest): Promise<IssueQuestionRow>;
  expireDue(projectId: number, limit?: number): Promise<number>;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export interface LockedRunContext {
  issue: IssueRow;
  order: WorkOrderRow;
  run: RunRow;
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function parseRef(ref: RunRef): RunRef {
  const parsed = runRefSchema.safeParse(ref);
  if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
  return parsed.data;
}

/**
 * Lock a run's project → issue → order → run chain (CONTRACT order; the
 * caller holds no other managed locks). The peeks only locate ids; every
 * decision is re-read under lock. These project-first paths must never
 * take the agent lock — that is what keeps acquisition's documented
 * agent-before-project exception (see workQueue.ts) deadlock-free.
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
  actor: { kind: 'agent' | 'user' | null; token?: { tokenId: number; tokenName: string } };
  payloadExtra: Record<string, unknown>;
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
  const delay = opts.retryable ? retryDelayMs(opts.failureCount, maxAttempts) : null;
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
        const contextVersion = ctx.issue.contextVersion + 1;
        await tx
          .update(issues)
          .set({ contextVersion })
          .where(eq(issues.id, ctx.issue.id));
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
  ): Promise<ReleaseRunResponse> {
    const parsedRef = parseRef(ref);
    const parsed = releaseRunRequestSchema.safeParse({ reason, retryable });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    const normalized = normalizeTokenOwner(owner);
    const actor = normalized.tokenName
      ? { kind: 'agent' as const, token: { tokenId: normalized.tokenId, tokenName: normalized.tokenName } }
      : { kind: 'agent' as const };

    // Server-side clamp: `invalid_result` and `workspace_uncertain` are
    // nonretryable failures regardless of the caller's `retryable`
    // flag (same pattern as `voluntary` below) — the caller can report
    // what happened, never whether the work may be retried. The receipt
    // digest still pins the caller's raw input.
    const effectiveRetryable =
      parsed.data.retryable &&
      parsed.data.reason !== 'invalid_result' &&
      parsed.data.reason !== 'workspace_uncertain';
    const outcome = await withReceipt<ReleaseRunResponse>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'release_run',
        requestId: parsedRef.requestId,
        input: { runId: parsedRef.runId, reason: parsed.data.reason, retryable: parsed.data.retryable },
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
        if (parsed.data.reason === 'voluntary') {
          await tx
            .update(agentRuns)
            .set({ state: 'released', finishedAt: at, failureCode: null })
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
          return { resultRef: `agent_run:${ctx.run.id}`, value: { orderState: updated.state } };
        }
        await tx
          .update(agentRuns)
          .set({ state: 'failed', finishedAt: at, failureCode: parsed.data.reason })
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
          .set({ state: 'waiting_answer', finishedAt: at, handoffMd: data.handoffMd })
          .where(eq(agentRuns.id, ctx.run.id));
        await tx
          .update(workOrders)
          .set({ state: 'waiting_answer', retryAt: null, holdReason: null })
          .where(eq(workOrders.id, ctx.order.id));
        await tx
          .update(issues)
          .set({ contextVersion: ctx.issue.contextVersion + 1 })
          .where(eq(issues.id, ctx.issue.id));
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
    return outcome.value;
  }

  async function expireDue(projectId: number, limit = EXPIRE_BATCH_LIMIT): Promise<number> {
    if (!Number.isInteger(projectId) || projectId < 1) {
      throw new ApiError(400, 'Project id must be a positive integer', 'INVALID_RESULT');
    }
    return expireDueRuns(db, projectId, limit, now);
  }

  return { heartbeat, progress, release, ask, expireDue };
}
