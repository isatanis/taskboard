import { and, asc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  comments,
  deliveries,
  issuePullRequests,
  issues,
  issueQuestions,
  projects,
  pullRequests,
  workEvents,
  workOrders,
} from '../db/schema.js';
import type {
  InsightsRange,
  InsightsResponse,
  IssueStatus,
  ManagedInsights,
  Priority,
} from '../../shared/contracts.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

const RANGE_DAYS: Record<Exclude<InsightsRange, 'all'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

const ALL_STATUSES = new Set<string>([
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
]);

// Statuses with a meaningful "time spent" average. Terminal statuses are
// excluded: time in `done`/`cancelled` is open-ended and not a bottleneck.
const TIME_IN_STATUS: Array<'backlog' | 'todo' | 'in_progress' | 'blocked' | 'review'> = [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
];

const PRIORITIES: Priority[] = ['urgent', 'high', 'medium', 'low', 'none'];

/** Arithmetic mean of duration samples (ms); null when there are none. */
export function averageDurationMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Median of duration samples (ms); null when there are none.
 * Method: sort ascending; odd counts take the middle value, even counts
 * take the mean of the two middle values. This is the exact median, not an
 * approximation derived from the mean.
 */
export function medianDurationMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface InsightsService {
  getInsights(range: InsightsRange, now?: Date): Promise<InsightsResponse>;
}

// ---------------------------------------------------------------------------
// Managed outcome samples (6B).
//
// A work cycle is the initial approved order plus its revisions (orders
// chained by supersession) up to acceptance or cancellation; a
// re-opened accepted issue starts a new cycle with its next approval.
// Every figure below is derived only from attempt/delivery facts —
// run intervals and states, order timestamps, paired work events,
// question rows — never from an issue's current assignee or its first
// move to done (the legacy proxies above). Definitions:
// - active time: sum of terminal run durations (finished-started);
//   expired runs contribute the lease-bounded interval
//   (min(finished, expiresAt)-started), flagged as estimated. Null
//   while any attempt is still running.
// - queue wait: initial approval -> first run start.
// - answer wait: per answered question, question_opened ->
//   question_answered when both events exist, else that question's
//   createdAt -> answeredAt; summed over the cycle (null when no
//   question was answered).
// - review wait: delivery_submitted -> order_accepted on the
//   accepted order (null unless accepted).
// - first pass: accepted, exactly one attempt, it succeeded, no
//   failed/expired attempt and no revision. A waiting_answer attempt
//   counts as an attempt, so ask-then-succeed is not first pass.
// - rework: the cycle contains a revision (more than one order),
//   including a factory system repair.
// - intervention: an owner answer, a manual retry, or an owner
//   revision occurred (routine final acceptance alone does not count).
//   A factory system repair counts as rework.
// - reopen: a reopen event within seven days of acceptance; null
//   until seven days of follow-up have elapsed in the window.
// - cost: summed over ALL attempts only when every attempt is priced
//   in a single currency; otherwise null (never estimated, never
//   mixed across currencies).
// Waits prefer paired work events and fall back to the persisted
// timestamps of the same facts when a pair has no event row.
// ---------------------------------------------------------------------------

const SEVEN_DAYS_MS = 7 * DAY_MS;

export interface ManagedRunFact {
  id: number;
  orderId: number;
  state: string;
  startedAtMs: number;
  finishedAtMs: number | null;
  expiresAtMs: number | null;
  costMicros: number | null;
  currency: string | null;
  agentId: number;
  agentDisplayName: string;
  /** True when a delivery row names this run as its submitting attempt. */
  hasDelivery?: boolean;
}

export interface ManagedOrderFact {
  id: number;
  issueId: number;
  state: string;
  approvedAtMs: number;
  submittedAtMs: number | null;
  acceptedAtMs: number | null;
  endedAtMs: number | null;
}

export interface ManagedEventFact {
  kind: string;
  atMs: number;
  orderId: number | null;
  runId: number | null;
  questionId: number | null;
  supersedesOrderId: number | null;
  actorKind: string;
}

export interface ManagedQuestionFact {
  id: number;
  runId: number | null;
  createdAtMs: number;
  answeredAtMs: number | null;
  answeredByKind: string | null;
  status: string;
}

export interface ManagedCycleFacts {
  issueId: number;
  orders: ManagedOrderFact[];
  runs: ManagedRunFact[];
  events: ManagedEventFact[];
  questions: ManagedQuestionFact[];
  reopenTimesMs: number[];
}

export interface ManagedCycleSample {
  orderIds: number[];
  acceptedAtMs: number | null;
  cancelledAtMs: number | null;
  /** Last order superseded with no successor: the chain has ended. */
  endedBySupersession: boolean;
  attemptCount: number;
  successfulAttemptCount: number;
  expiredRunCount: number;
  hasFailureOrExpiry: boolean;
  hasRevision: boolean;
  hasOwnerAnswer: boolean;
  hasManualRetry: boolean;
  intervention: boolean;
  firstPass: boolean;
  reopenedWithinSevenDays: boolean | null;
  activeMs: number | null;
  /** Portion of activeMs from lease-bounded expired intervals. */
  activeEstimatedMs: number;
  queueWaitMs: number | null;
  answerWaitMs: number | null;
  reviewWaitMs: number | null;
  costMicros: number | null;
  costCurrency: string | null;
  costCurrencies: string[];
  pricedRunCount: number;
  runCount: number;
  deliveringAgentId: number | null;
  deliveringAgentDisplayName: string | null;
}

function nonNegativeMs(value: number): number | null {
  return value >= 0 ? value : null;
}

/** Summarize one work cycle from its persisted facts (see definitions above). */
export function summarizeManagedCycle(
  facts: ManagedCycleFacts,
  windowEndMs: number,
): ManagedCycleSample {
  const orders = [...facts.orders].sort(
    (a, b) => a.approvedAtMs - b.approvedAtMs || a.id - b.id,
  );
  const runs = facts.runs;
  const events = facts.events;
  const acceptedOrder =
    orders.find((o) => o.acceptedAtMs !== null) ?? null;
  const acceptedAtMs = acceptedOrder?.acceptedAtMs ?? null;
  const lastOrder = orders[orders.length - 1] ?? null;
  const cancelledAtMs =
    lastOrder !== null && lastOrder.state === 'cancelled'
      ? lastOrder.endedAtMs
      : null;

  const successfulAttemptCount = runs.filter((r) => r.state === 'succeeded').length;
  const expiredRunCount = runs.filter((r) => r.state === 'expired').length;
  const hasFailureOrExpiry = runs.some(
    (r) => r.state === 'failed' || r.state === 'expired',
  );
  const hasRevision =
    orders.length > 1 ||
    events.some(
      (e) => e.kind === 'order_approved' && e.supersedesOrderId !== null,
    );
  const hasOwnerRevision = events.some(
    (e) =>
      e.kind === 'order_approved' &&
      e.supersedesOrderId !== null &&
      e.actorKind === 'user',
  );
  const hasOwnerAnswer =
    facts.questions.some(
      (q) => q.answeredByKind === 'user' && q.answeredAtMs !== null,
    ) ||
    events.some(
      (e) => e.kind === 'question_answered' && e.actorKind === 'user',
    );
  const hasManualRetry = events.some((e) => e.kind === 'order_retried');
  const intervention = hasOwnerAnswer || hasManualRetry || hasOwnerRevision;
  const firstPass =
    acceptedAtMs !== null &&
    runs.length === 1 &&
    successfulAttemptCount === 1 &&
    !hasFailureOrExpiry &&
    !hasRevision;

  // Active time from terminal intervals only.
  let activeMs: number | null = null;
  let activeEstimatedMs = 0;
  if (
    runs.length > 0 &&
    runs.every((r) => r.state !== 'running' && r.finishedAtMs !== null)
  ) {
    let total = 0;
    let valid = true;
    for (const run of runs) {
      const finished = run.finishedAtMs!;
      let duration: number;
      if (run.state === 'expired') {
        const boundedEnd =
          run.expiresAtMs !== null ? Math.min(finished, run.expiresAtMs) : finished;
        duration = boundedEnd - run.startedAtMs;
        if (duration >= 0) activeEstimatedMs += duration;
      } else {
        duration = finished - run.startedAtMs;
      }
      if (duration < 0) {
        valid = false;
        break;
      }
      total += duration;
    }
    activeMs = valid ? total : null;
    if (activeMs === null) activeEstimatedMs = 0;
  }

  // Queue wait: initial approval -> first run start.
  let queueWaitMs: number | null = null;
  if (runs.length > 0 && orders.length > 0) {
    const firstRunStart = Math.min(...runs.map((r) => r.startedAtMs));
    const approvalEvent = events.find(
      (e) => e.kind === 'order_approved' && e.orderId === orders[0].id,
    );
    const base = approvalEvent?.atMs ?? orders[0].approvedAtMs;
    const startEvent = events.find((e) => e.kind === 'run_started');
    queueWaitMs = nonNegativeMs((startEvent?.atMs ?? firstRunStart) - base);
  }

  // Answer wait, per question: the paired-event interval when both
  // events exist for that question, otherwise that question's
  // persisted createdAt -> answeredAt timestamps. Mixed cycles sum
  // each question by whichever facts it actually has.
  let answerWaitMs: number | null = null;
  const openedByQuestion = new Map<number, number>();
  const answeredByQuestion = new Map<number, number>();
  for (const e of events) {
    if (e.questionId === null) continue;
    if (e.kind === 'question_opened') openedByQuestion.set(e.questionId, e.atMs);
    if (e.kind === 'question_answered') answeredByQuestion.set(e.questionId, e.atMs);
  }
  const answerWaits: number[] = [];
  for (const question of facts.questions) {
    const openedAt = openedByQuestion.get(question.id);
    const answeredAt = answeredByQuestion.get(question.id);
    if (openedAt !== undefined && answeredAt !== undefined) {
      if (answeredAt >= openedAt) answerWaits.push(answeredAt - openedAt);
    } else if (question.answeredAtMs !== null) {
      const wait = question.answeredAtMs - question.createdAtMs;
      if (wait >= 0) answerWaits.push(wait);
    }
  }
  // Event pairs whose question row was not supplied still count.
  const knownQuestionIds = new Set(facts.questions.map((q) => q.id));
  for (const [questionId, answeredAt] of answeredByQuestion) {
    if (knownQuestionIds.has(questionId)) continue;
    const openedAt = openedByQuestion.get(questionId);
    if (openedAt !== undefined && answeredAt >= openedAt) {
      answerWaits.push(answeredAt - openedAt);
    }
  }
  answerWaitMs =
    answerWaits.length > 0
      ? answerWaits.reduce((sum, v) => sum + v, 0)
      : null;

  // Review wait: submission -> acceptance on the accepted order.
  let reviewWaitMs: number | null = null;
  if (acceptedOrder !== null && acceptedAtMs !== null) {
    const submittedEvent = events.find(
      (e) => e.kind === 'delivery_submitted' && e.orderId === acceptedOrder.id,
    );
    const acceptedEvent = events.find(
      (e) => e.kind === 'order_accepted' && e.orderId === acceptedOrder.id,
    );
    if (submittedEvent && acceptedEvent) {
      reviewWaitMs = nonNegativeMs(acceptedEvent.atMs - submittedEvent.atMs);
    } else if (acceptedOrder.submittedAtMs !== null) {
      reviewWaitMs = nonNegativeMs(acceptedAtMs - acceptedOrder.submittedAtMs);
    }
  }

  // Reopen within seven days, only with a full follow-up window.
  let reopenedWithinSevenDays: boolean | null = null;
  if (acceptedAtMs !== null && windowEndMs >= acceptedAtMs + SEVEN_DAYS_MS) {
    reopenedWithinSevenDays = facts.reopenTimesMs.some(
      (t) => t >= acceptedAtMs && t - acceptedAtMs <= SEVEN_DAYS_MS,
    );
  }

  // Cost across all attempts, single currency only.
  const pricedRuns = runs.filter(
    (r) => r.costMicros !== null && r.currency !== null,
  );
  const costCurrencies = [...new Set(pricedRuns.map((r) => r.currency!))].sort();
  const fullyPriced = runs.length > 0 && pricedRuns.length === runs.length;
  const costMicros =
    fullyPriced && costCurrencies.length === 1
      ? pricedRuns.reduce((sum, r) => sum + r.costMicros!, 0)
      : null;
  const costCurrency = costMicros !== null ? costCurrencies[0] : null;

  // Delivering attempt: the successful run that submitted a delivery
  // (fallback: the accepted order's successful run) — never the
  // issue's current assignee.
  const byRecency = (a: ManagedRunFact, b: ManagedRunFact) =>
    (b.finishedAtMs ?? 0) - (a.finishedAtMs ?? 0) || b.id - a.id;
  const deliveringRun =
    runs
      .filter((r) => r.hasDelivery === true && r.state === 'succeeded')
      .sort(byRecency)[0] ??
    (acceptedOrder !== null
      ? runs
          .filter((r) => r.orderId === acceptedOrder.id && r.state === 'succeeded')
          .sort(byRecency)[0] ?? null
      : null);

  return {
    orderIds: orders.map((o) => o.id),
    acceptedAtMs,
    cancelledAtMs,
    endedBySupersession: lastOrder !== null && lastOrder.state === 'superseded',
    attemptCount: runs.length,
    successfulAttemptCount,
    expiredRunCount,
    hasFailureOrExpiry,
    hasRevision,
    hasOwnerAnswer,
    hasManualRetry,
    intervention,
    firstPass,
    reopenedWithinSevenDays,
    activeMs,
    activeEstimatedMs,
    queueWaitMs,
    answerWaitMs,
    reviewWaitMs,
    costMicros,
    costCurrency,
    costCurrencies,
    pricedRunCount: pricedRuns.length,
    runCount: runs.length,
    deliveringAgentId: deliveringRun?.agentId ?? null,
    deliveringAgentDisplayName: deliveringRun?.agentDisplayName ?? null,
  };
}

function managedRate(numerator: number, denominator: number) {
  return {
    numerator,
    denominator,
    rate: denominator === 0 ? null : numerator / denominator,
  };
}

function durationStats(values: number[]) {
  return {
    averageMs: averageDurationMs(values),
    medianMs: medianDurationMs(values),
    sampleCount: values.length,
  };
}

function emptyManagedInsights(): ManagedInsights {
  return {
    coverageStart: null,
    acceptedCycles: 0,
    partialHistoryAcceptedCycles: 0,
    firstPass: managedRate(0, 0),
    rework: managedRate(0, 0),
    intervention: managedRate(0, 0),
    reopen: managedRate(0, 0),
    activeTime: { ...durationStats([]), estimatedExpiredRunCount: 0 },
    queueWait: durationStats([]),
    answerWait: durationStats([]),
    reviewWait: durationStats([]),
    costByCurrency: [],
    costCoverage: {
      acceptedCycles: 0,
      fullyPricedAcceptedCycles: 0,
      mixedCurrencyAcceptedCycles: 0,
    },
    cancelledCycles: 0,
    runOutcomes: {
      succeeded: 0,
      waitingAnswer: 0,
      failed: 0,
      expired: 0,
      cancelled: 0,
      released: 0,
    },
    openCycles: 0,
    byAgent: [],
  };
}

interface StatusTransition {
  atMs: number;
  from: string | null;
  to: string;
}

function payloadString(payload: unknown, key: string): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Managed outcome block (6B): grouped reads over orders, runs, events,
 * questions and deliveries of managed-family projects (managed +
 * paused), aggregated in memory — no history query per issue. Outcomes
 * are bucketed by acceptance time in the half-open window
 * [rangeStart, windowEnd). Cycles approved before the first recorded
 * work event are partial history: excluded from rate denominators and
 * paired-event wait samples, but their persisted run intervals still
 * count toward active time (and their priced attempts toward cost
 * coverage when present).
 */
async function loadManagedInsights(
  db: Db,
  rangeStartMs: number | null,
  windowEndMs: number,
): Promise<ManagedInsights> {
  const inWindow = (t: number) =>
    t < windowEndMs && (rangeStartMs === null || t >= rangeStartMs);

  const managedProjectRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.executionMode, ['managed', 'paused']));
  const managedProjectIds = managedProjectRows.map((r) => r.id);
  if (managedProjectIds.length === 0) return emptyManagedInsights();

  // Issue-count Insights hide steps, but managed outcomes still read
  // review and QA orders, runs, questions and events on those steps.
  const managedIssueRows = await db
    .select({ id: issues.id })
    .from(issues)
    .where(inArray(issues.projectId, managedProjectIds));
  const managedIssueIds = managedIssueRows.map((r) => r.id);
  if (managedIssueIds.length === 0) return emptyManagedInsights();

  const [orderRows, eventRows, questionRows] = await Promise.all([
    db
      .select({
        id: workOrders.id,
        issueId: workOrders.issueId,
        state: workOrders.state,
        approvedAt: workOrders.approvedAt,
        submittedAt: workOrders.submittedAt,
        acceptedAt: workOrders.acceptedAt,
        endedAt: workOrders.endedAt,
      })
      .from(workOrders)
      .where(inArray(workOrders.issueId, managedIssueIds))
      .orderBy(asc(workOrders.issueId), asc(workOrders.approvedAt), asc(workOrders.id)),
    db
      .select({
        issueId: workEvents.issueId,
        orderId: workEvents.orderId,
        runId: workEvents.runId,
        questionId: workEvents.questionId,
        supersedesOrderId: workEvents.supersedesOrderId,
        kind: workEvents.kind,
        at: workEvents.at,
        actorKind: workEvents.actorKind,
      })
      .from(workEvents)
      .where(inArray(workEvents.issueId, managedIssueIds))
      .orderBy(asc(workEvents.at), asc(workEvents.id)),
    db
      .select({
        id: issueQuestions.id,
        issueId: issueQuestions.issueId,
        runId: issueQuestions.runId,
        createdAt: issueQuestions.createdAt,
        answeredAt: issueQuestions.answeredAt,
        answeredByKind: issueQuestions.answeredByKind,
        status: issueQuestions.status,
      })
      .from(issueQuestions)
      .where(
        and(
          inArray(issueQuestions.issueId, managedIssueIds),
          sql`${issueQuestions.runId} is not null`,
        ),
      ),
  ]);

  const coverageStartMs =
    eventRows.length > 0 ? eventRows[0].at.getTime() : null;
  if (orderRows.length === 0) {
    const empty = emptyManagedInsights();
    return {
      ...empty,
      coverageStart:
        coverageStartMs === null ? null : new Date(coverageStartMs).toISOString(),
    };
  }

  const orderIds = orderRows.map((o) => o.id);
  const [runRows, deliveryRows] = await Promise.all([
    db
      .select({
        id: agentRuns.id,
        orderId: agentRuns.orderId,
        state: agentRuns.state,
        startedAt: agentRuns.startedAt,
        finishedAt: agentRuns.finishedAt,
        expiresAt: agentRuns.expiresAt,
        costMicros: agentRuns.usageCostMicros,
        currency: agentRuns.usageCurrency,
        agentId: agentRuns.agentId,
        agentDisplayName: agentRuns.agentDisplayName,
      })
      .from(agentRuns)
      .where(inArray(agentRuns.orderId, orderIds)),
    db
      .select({ orderId: deliveries.orderId, runId: deliveries.runId })
      .from(deliveries)
      .where(inArray(deliveries.orderId, orderIds)),
  ]);
  const deliveringRunIds = new Set(deliveryRows.map((d) => d.runId));

  const ordersByIssue = new Map<number, ManagedOrderFact[]>();
  for (const row of orderRows) {
    const fact: ManagedOrderFact = {
      id: row.id,
      issueId: row.issueId,
      state: row.state,
      approvedAtMs: row.approvedAt.getTime(),
      submittedAtMs: row.submittedAt?.getTime() ?? null,
      acceptedAtMs: row.acceptedAt?.getTime() ?? null,
      endedAtMs: row.endedAt?.getTime() ?? null,
    };
    const list = ordersByIssue.get(row.issueId) ?? [];
    list.push(fact);
    ordersByIssue.set(row.issueId, list);
  }
  const runsByOrder = new Map<number, ManagedRunFact[]>();
  for (const row of runRows) {
    const fact: ManagedRunFact = {
      id: row.id,
      orderId: row.orderId,
      state: row.state,
      startedAtMs: row.startedAt.getTime(),
      finishedAtMs: row.finishedAt?.getTime() ?? null,
      expiresAtMs: row.expiresAt?.getTime() ?? null,
      costMicros: row.costMicros,
      currency: row.currency,
      agentId: row.agentId,
      agentDisplayName: row.agentDisplayName,
      hasDelivery: deliveringRunIds.has(row.id),
    };
    const list = runsByOrder.get(row.orderId) ?? [];
    list.push(fact);
    runsByOrder.set(row.orderId, list);
  }
  const eventsByIssue = new Map<number, ManagedEventFact[]>();
  for (const row of eventRows) {
    const fact: ManagedEventFact = {
      kind: row.kind,
      atMs: row.at.getTime(),
      orderId: row.orderId,
      runId: row.runId,
      questionId: row.questionId,
      supersedesOrderId: row.supersedesOrderId,
      actorKind: row.actorKind,
    };
    const list = eventsByIssue.get(row.issueId) ?? [];
    list.push(fact);
    eventsByIssue.set(row.issueId, list);
  }
  const questionsByIssue = new Map<number, ManagedQuestionFact[]>();
  for (const row of questionRows) {
    const fact: ManagedQuestionFact = {
      id: row.id,
      runId: row.runId,
      createdAtMs: row.createdAt.getTime(),
      answeredAtMs: row.answeredAt?.getTime() ?? null,
      answeredByKind: row.answeredByKind,
      status: row.status,
    };
    const list = questionsByIssue.get(row.issueId) ?? [];
    list.push(fact);
    questionsByIssue.set(row.issueId, list);
  }

  interface CycleRecord {
    sample: ReturnType<typeof summarizeManagedCycle>;
    partial: boolean;
  }
  const cycles: CycleRecord[] = [];
  for (const [issueId, issueOrders] of ordersByIssue) {
    const sorted = [...issueOrders].sort(
      (a, b) => a.approvedAtMs - b.approvedAtMs || a.id - b.id,
    );
    // Segmentation: a new cycle starts after an accepted or cancelled
    // order; a superseded order chains its successor into the cycle.
    const groups: ManagedOrderFact[][] = [];
    for (const order of sorted) {
      const prevGroup = groups[groups.length - 1];
      const prev = prevGroup?.[prevGroup.length - 1];
      if (!prev || prev.state === 'accepted' || prev.state === 'cancelled') {
        groups.push([order]);
      } else {
        prevGroup.push(order);
      }
    }
    const issueEvents = eventsByIssue.get(issueId) ?? [];
    const issueQuestionsAll = questionsByIssue.get(issueId) ?? [];
    groups.forEach((group, index) => {
      const groupIds = new Set(group.map((o) => o.id));
      const groupRuns = group.flatMap((o) => runsByOrder.get(o.id) ?? []);
      const accepted = group.find((o) => o.acceptedAtMs !== null) ?? null;
      const nextApprovedAt =
        index + 1 < groups.length ? groups[index + 1][0].approvedAtMs : null;
      const cycleEvents = issueEvents.filter((e) => {
        if (e.orderId !== null && groupIds.has(e.orderId)) return true;
        // Order-less reopen facts belong to the cycle they reopen.
        return (
          e.kind === 'issue_reopened' &&
          accepted !== null &&
          e.atMs >= (accepted.acceptedAtMs ?? 0) &&
          (nextApprovedAt === null || e.atMs < nextApprovedAt)
        );
      });
      const runIds = new Set(groupRuns.map((r) => r.id));
      const sample = summarizeManagedCycle(
        {
          issueId,
          orders: group,
          runs: groupRuns,
          events: cycleEvents,
          questions: issueQuestionsAll.filter(
            (q) => q.runId !== null && runIds.has(q.runId),
          ),
          reopenTimesMs: cycleEvents
            .filter((e) => e.kind === 'issue_reopened')
            .map((e) => e.atMs),
        },
        windowEndMs,
      );
      const firstApprovedAtMs = group[0].approvedAtMs;
      cycles.push({
        sample,
        partial:
          coverageStartMs === null || firstApprovedAtMs < coverageStartMs,
      });
    });
  }

  const acceptedInWindow = cycles.filter(
    (c) =>
      c.sample.acceptedAtMs !== null && inWindow(c.sample.acceptedAtMs),
  );
  const eligible = acceptedInWindow.filter((c) => !c.partial);

  const reopenDenom = eligible.filter(
    (c) => c.sample.reopenedWithinSevenDays !== null,
  );
  const eligibleSamples = eligible.map((c) => c.sample);
  const activeSamples = acceptedInWindow
    .map((c) => c.sample)
    .filter((s) => s.activeMs !== null);
  const waitSamples = (pick: (s: typeof eligibleSamples[number]) => number | null) =>
    eligibleSamples.map(pick).filter((v): v is number => v !== null);

  const runOutcomes = {
    succeeded: 0,
    waitingAnswer: 0,
    failed: 0,
    expired: 0,
    cancelled: 0,
    released: 0,
  };
  for (const row of runRows) {
    if (row.finishedAt === null || !inWindow(row.finishedAt.getTime())) continue;
    if (row.state === 'succeeded') runOutcomes.succeeded += 1;
    else if (row.state === 'waiting_answer') runOutcomes.waitingAnswer += 1;
    else if (row.state === 'failed') runOutcomes.failed += 1;
    else if (row.state === 'expired') runOutcomes.expired += 1;
    else if (row.state === 'cancelled') runOutcomes.cancelled += 1;
    else if (row.state === 'released') runOutcomes.released += 1;
  }

  const costGroups = new Map<
    string,
    { cycles: number; totalCostMicros: number }
  >();
  let fullyPricedAcceptedCycles = 0;
  let mixedCurrencyAcceptedCycles = 0;
  for (const { sample } of acceptedInWindow) {
    const fullyPriced =
      sample.runCount > 0 && sample.pricedRunCount === sample.runCount;
    if (fullyPriced && sample.costCurrencies.length > 1) {
      mixedCurrencyAcceptedCycles += 1;
    } else if (fullyPriced) {
      fullyPricedAcceptedCycles += 1;
    }
    if (sample.costMicros !== null && sample.costCurrency !== null) {
      const group = costGroups.get(sample.costCurrency) ?? {
        cycles: 0,
        totalCostMicros: 0,
      };
      group.cycles += 1;
      group.totalCostMicros += sample.costMicros;
      costGroups.set(sample.costCurrency, group);
    }
  }

  const agentCounts = new Map<
    number,
    { agentDisplayName: string; acceptedCycles: number }
  >();
  for (const { sample } of acceptedInWindow) {
    if (sample.deliveringAgentId === null) continue;
    const existing = agentCounts.get(sample.deliveringAgentId);
    if (existing) existing.acceptedCycles += 1;
    else {
      agentCounts.set(sample.deliveringAgentId, {
        agentDisplayName: sample.deliveringAgentDisplayName ?? '',
        acceptedCycles: 1,
      });
    }
  }

  return {
    coverageStart:
      coverageStartMs === null ? null : new Date(coverageStartMs).toISOString(),
    acceptedCycles: acceptedInWindow.length,
    partialHistoryAcceptedCycles: acceptedInWindow.filter((c) => c.partial).length,
    firstPass: managedRate(
      eligibleSamples.filter((s) => s.firstPass).length,
      eligible.length,
    ),
    rework: managedRate(
      eligibleSamples.filter((s) => s.hasRevision).length,
      eligible.length,
    ),
    intervention: managedRate(
      eligibleSamples.filter((s) => s.intervention).length,
      eligible.length,
    ),
    reopen: managedRate(
      reopenDenom.filter((c) => c.sample.reopenedWithinSevenDays === true).length,
      reopenDenom.length,
    ),
    activeTime: {
      ...durationStats(activeSamples.map((s) => s.activeMs!)),
      estimatedExpiredRunCount: activeSamples.reduce(
        (sum, s) => sum + s.expiredRunCount,
        0,
      ),
    },
    queueWait: durationStats(waitSamples((s) => s.queueWaitMs)),
    answerWait: durationStats(waitSamples((s) => s.answerWaitMs)),
    reviewWait: durationStats(waitSamples((s) => s.reviewWaitMs)),
    costByCurrency: [...costGroups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, group]) => ({
        currency,
        acceptedCycles: group.cycles,
        totalCostMicros: group.totalCostMicros,
        costPerAcceptedCycleMicros: group.totalCostMicros / group.cycles,
      })),
    costCoverage: {
      acceptedCycles: acceptedInWindow.length,
      fullyPricedAcceptedCycles,
      mixedCurrencyAcceptedCycles,
    },
    cancelledCycles: cycles.filter(
      (c) =>
        c.sample.cancelledAtMs !== null && inWindow(c.sample.cancelledAtMs),
    ).length,
    runOutcomes,
    // Open = neither accepted nor cancelled, and not a superseded
    // chain that ended with no successor order.
    openCycles: cycles.filter(
      (c) =>
        c.sample.acceptedAtMs === null &&
        c.sample.cancelledAtMs === null &&
        !c.sample.endedBySupersession,
    ).length,
    byAgent: [...agentCounts.entries()]
      .map(([agentId, v]) => ({
        agentId,
        agentDisplayName: v.agentDisplayName,
        acceptedCycles: v.acceptedCycles,
      }))
      .sort(
        (a, b) =>
          b.acceptedCycles - a.acceptedCycles ||
          (a.agentDisplayName < b.agentDisplayName
            ? -1
            : a.agentDisplayName > b.agentDisplayName
              ? 1
              : 0) ||
          a.agentId - b.agentId,
      ),
  };
}

export function createInsightsService(db: Db): InsightsService {
  async function getInsights(
    range: InsightsRange,
    now: Date = new Date(),
  ): Promise<InsightsResponse> {
    const nowMs = now.getTime();
    const rangeStartMs =
      range === 'all' ? null : nowMs - RANGE_DAYS[range] * DAY_MS;
    const inRange = (t: number) =>
      t <= nowMs && (rangeStartMs === null || t >= rangeStartMs);

    // Bulk-load everything the aggregation needs in a handful of queries
    // (issues+projects, status/pr activities, two counts) and aggregate in
    // memory — no per-issue/per-PR follow-up queries (no N+1).
    const [issueRows, activityRows, agentCommentRows, openPrRows] =
      await Promise.all([
        db
          .select({
            issue: issues,
            projectName: projects.name,
            projectKey: projects.keyPrefix,
          })
          .from(issues)
          .innerJoin(projects, eq(projects.id, issues.projectId))
          .where(eq(issues.kind, 'task'))
          .orderBy(asc(issues.id)),
        db
          .select({
            issueId: activities.issueId,
            kind: activities.kind,
            payload: activities.payload,
            createdAt: activities.createdAt,
          })
          .from(activities)
          .where(inArray(activities.kind, ['status_changed', 'pr_merged']))
          .orderBy(asc(activities.createdAt), asc(activities.id)),
        db
          .select({ value: sql<number>`count(*)::int` })
          .from(comments)
          .innerJoin(issues, eq(issues.id, comments.issueId))
          .where(
            and(
              eq(comments.authorKind, 'agent'),
              eq(issues.kind, 'task'),
              lte(comments.createdAt, now),
              ...(rangeStartMs === null
                ? []
                : [gte(comments.createdAt, new Date(rangeStartMs))]),
            ),
          ),
        // Open *linked* PRs recorded more than 7d ago. `createdAt` here is
        // when the PR was first recorded/linked in Taskboard (there is no
        // GitHub-side created_at column); this is a current-state count,
        // independent of the selected range.
        db
          .select({ value: sql<number>`count(*)::int` })
          .from(pullRequests)
          .where(
            and(
              eq(pullRequests.state, 'open'),
              lt(pullRequests.createdAt, new Date(nowMs - 7 * DAY_MS)),
              sql`exists (select 1 from ${issuePullRequests} where ${issuePullRequests.pullRequestId} = ${pullRequests.id})`,
            ),
          ),
      ]);

    const transitionsByIssue = new Map<number, StatusTransition[]>();
    const prMergedByIssue = new Map<number, number[]>();
    for (const row of activityRows) {
      if (row.kind === 'status_changed') {
        const to = payloadString(row.payload, 'to');
        // Rows without a usable `to` status cannot bound an interval —
        // skip them rather than inventing a transition.
        if (to === null || !ALL_STATUSES.has(to)) continue;
        const list = transitionsByIssue.get(row.issueId) ?? [];
        list.push({
          atMs: row.createdAt.getTime(),
          from: payloadString(row.payload, 'from'),
          to,
        });
        transitionsByIssue.set(row.issueId, list);
      } else {
        const list = prMergedByIssue.get(row.issueId) ?? [];
        list.push(row.createdAt.getTime());
        prMergedByIssue.set(row.issueId, list);
      }
    }

    const leadDurations: number[] = [];
    const prLatencies: number[] = [];
    const claimDurations: number[] = [];
    const timeInStatusSamples = new Map<string, number[]>(
      TIME_IN_STATUS.map((status) => [status, []]),
    );
    const stuck: InsightsResponse['stuck'] = [];
    let createdInRange = 0;
    let completedInRange = 0;
    let agentCompletedInRange = 0;

    const priorityCounts = new Map<Priority, number>(
      PRIORITIES.map((priority) => [priority, 0]),
    );
    const labelCounts = new Map<string, number>();
    const projectCounts = new Map<
      number,
      { projectId: number; projectName: string; projectKey: string; count: number }
    >();

    interface FlowEvent {
      atMs: number;
      kind: 'created' | 'completed';
    }
    const flowEvents: FlowEvent[] = [];

    for (const { issue, projectName, projectKey } of issueRows) {
      const createdMs = issue.createdAt.getTime();
      const transitions = transitionsByIssue.get(issue.id) ?? [];
      const prMergedTimes = prMergedByIssue.get(issue.id) ?? [];

      // Completion time: first entry into `done`. Legacy issues completed
      // by a PR merge before the merge path recorded `status_changed`
      // have no such row; for a currently-`done` issue the earliest
      // `pr_merged` activity is the only possible completion moment (the
      // status update and that activity shared one transaction), so it is
      // used as-is — no duration is fabricated beyond recorded events.
      const doneTransition = transitions.find((t) => t.to === 'done');
      let completedMs: number | null = doneTransition?.atMs ?? null;
      if (completedMs === null && issue.status === 'done' && prMergedTimes.length > 0) {
        completedMs = prMergedTimes[0];
      }

      // Time-in-status intervals: issues are always created in `backlog`
      // (the create path never sets a status), and each `status_changed`
      // activity closes one interval and opens the next. Intervals are
      // clipped to the selected range; the still-open interval ends now.
      let intervalStartMs = createdMs;
      let currentStatus: string = 'backlog';
      const closeInterval = (endMs: number) => {
        if (!timeInStatusSamples.has(currentStatus)) return;
        const clippedStart =
          rangeStartMs === null
            ? intervalStartMs
            : Math.max(intervalStartMs, rangeStartMs);
        const clippedEnd = Math.min(endMs, nowMs);
        if (clippedEnd > clippedStart) {
          timeInStatusSamples.get(currentStatus)!.push(clippedEnd - clippedStart);
        }
      };
      for (const transition of transitions) {
        closeInterval(transition.atMs);
        currentStatus = transition.to;
        intervalStartMs = transition.atMs;
      }
      closeInterval(nowMs);

      if (inRange(createdMs)) {
        createdInRange += 1;
        flowEvents.push({ atMs: createdMs, kind: 'created' });
        priorityCounts.set(issue.priority, (priorityCounts.get(issue.priority) ?? 0) + 1);
        for (const label of issue.labels) {
          if (label === '') continue;
          labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
        }
        const existing = projectCounts.get(issue.projectId);
        if (existing) {
          existing.count += 1;
        } else {
          projectCounts.set(issue.projectId, {
            projectId: issue.projectId,
            projectName,
            projectKey,
            count: 1,
          });
        }
      }

      if (completedMs !== null && inRange(completedMs)) {
        completedInRange += 1;
        flowEvents.push({ atMs: completedMs, kind: 'completed' });
        const leadMs = completedMs - createdMs;
        if (leadMs >= 0) leadDurations.push(leadMs);

        const mergesBeforeDone = prMergedTimes.filter((t) => t <= completedMs);
        if (mergesBeforeDone.length > 0) {
          prLatencies.push(completedMs - Math.max(...mergesBeforeDone));
        }

        if (issue.assigneeKind === 'agent') {
          agentCompletedInRange += 1;
          // Claim proxy: the first backlog/todo -> in_progress transition
          // (the shape `claimIssue` writes). Issues assigned to an agent
          // without such a transition still count as completed above but
          // contribute no claim-duration sample.
          const claim = transitions.find(
            (t) =>
              t.to === 'in_progress' &&
              (t.from === 'backlog' || t.from === 'todo'),
          );
          if (claim && completedMs >= claim.atMs) {
            claimDurations.push(completedMs - claim.atMs);
          }
        }
      }

      // Stuck: current status is a handoff bottleneck and the issue has
      // been there longer than 3d. `since` is the last transition into the
      // current status (createdAt fallback for rows seeded directly, or
      // the latest pr_merged for legacy PR-driven transitions).
      if (issue.status === 'in_progress' || issue.status === 'review') {
        const intoCurrent = transitions.filter((t) => t.to === issue.status);
        let sinceMs =
          intoCurrent.length > 0
            ? intoCurrent[intoCurrent.length - 1].atMs
            : createdMs;
        if (intoCurrent.length === 0 && prMergedTimes.length > 0) {
          sinceMs = Math.max(sinceMs, prMergedTimes[prMergedTimes.length - 1]);
        }
        const ageMs = nowMs - sinceMs;
        if (ageMs > 3 * DAY_MS) {
          stuck.push({
            issueKey: issue.key,
            title: issue.title,
            status: issue.status as IssueStatus,
            priority: issue.priority as Priority,
            since: new Date(sinceMs).toISOString(),
            ageMs,
            olderThan7d: ageMs > 7 * DAY_MS,
          });
        }
      }
    }

    stuck.sort((a, b) => b.ageMs - a.ageMs || a.issueKey.localeCompare(b.issueKey));

    // Flow buckets: 7-day buckets anchored at the range start (finite
    // ranges) or at the earliest issue creation (`all`). No events in
    // range means no buckets at all — the UI shows an empty state instead
    // of a zero-filled chart.
    const flow: InsightsResponse['flow'] = [];
    if (flowEvents.length > 0) {
      const anchorMs =
        rangeStartMs ??
        Math.min(...issueRows.map((row) => row.issue.createdAt.getTime()));
      const bucketStart = (index: number) => anchorMs + index * WEEK_MS;
      for (let index = 0; bucketStart(index) < nowMs || index === 0; index += 1) {
        flow.push({
          weekStart: new Date(bucketStart(index)).toISOString(),
          created: 0,
          completed: 0,
        });
        if (bucketStart(index) >= nowMs) break;
      }
      for (const event of flowEvents) {
        let index = Math.floor((event.atMs - anchorMs) / WEEK_MS);
        if (index < 0) index = 0;
        while (index >= flow.length) {
          flow.push({
            weekStart: new Date(bucketStart(flow.length)).toISOString(),
            created: 0,
            completed: 0,
          });
        }
        flow[index][event.kind] += 1;
      }
    }

    const topLabels = [...labelCounts.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
      .slice(0, 10);

    const byProject = [...projectCounts.values()].sort(
      (a, b) =>
        b.count - a.count ||
        (a.projectName < b.projectName ? -1 : a.projectName > b.projectName ? 1 : 0) ||
        a.projectId - b.projectId,
    );

    const managed = await loadManagedInsights(db, rangeStartMs, nowMs);

    return {
      range,
      rangeStart: rangeStartMs === null ? null : new Date(rangeStartMs).toISOString(),
      generatedAt: now.toISOString(),
      createdInRange,
      completedInRange,
      flow,
      leadTime: {
        basis: 'legacy_proxy' as const,
        averageMs: averageDurationMs(leadDurations),
        medianMs: medianDurationMs(leadDurations),
        sampleCount: leadDurations.length,
      },
      timeInStatus: TIME_IN_STATUS.map((status) => ({
        status,
        averageMs: averageDurationMs(timeInStatusSamples.get(status) ?? []),
        sampleCount: (timeInStatusSamples.get(status) ?? []).length,
      })),
      stuck,
      stuckOlderThan3d: stuck.length,
      stuckOlderThan7d: stuck.filter((issue) => issue.olderThan7d).length,
      prHandoff: {
        basis: 'legacy_proxy' as const,
        averageMergedToDoneMs: averageDurationMs(prLatencies),
        sampleCount: prLatencies.length,
        openLinkedOlderThan7dCount: openPrRows[0]?.value ?? 0,
      },
      agentThroughput: {
        // Legacy proxy (labelled): current-assignee + first-done
        // counting, retained for continuity — not attempt facts.
        basis: 'legacy_proxy' as const,
        completedInRange: agentCompletedInRange,
        averageClaimToCompletionMs: averageDurationMs(claimDurations),
        claimDurationSampleCount: claimDurations.length,
        agentCommentsInRange: agentCommentRows[0]?.value ?? 0,
      },
      managed,
      byPriority: PRIORITIES.map((priority) => ({
        priority,
        count: priorityCounts.get(priority) ?? 0,
      })),
      topLabels,
      byProject,
    };
  }

  return { getInsights };
}
