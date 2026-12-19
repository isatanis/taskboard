import { describe, it, expect } from 'vitest';
import {
  averageDurationMs,
  medianDurationMs,
  summarizeManagedCycle,
  type ManagedCycleFacts,
} from '../../src/server/services/insights.js';

describe('averageDurationMs', () => {
  it('returns null for no samples and the mean otherwise', () => {
    expect(averageDurationMs([])).toBeNull();
    expect(averageDurationMs([5])).toBe(5);
    expect(averageDurationMs([2, 4])).toBe(3);
    expect(averageDurationMs([1, 4, 10])).toBe(5);
  });
});

describe('medianDurationMs', () => {
  it('returns null for no samples', () => {
    expect(medianDurationMs([])).toBeNull();
  });

  it('odd counts take the middle value after sorting', () => {
    expect(medianDurationMs([7])).toBe(7);
    expect(medianDurationMs([10, 1, 4])).toBe(4);
    // Distinct from the mean (5) — guards against median-by-mean drift.
    expect(medianDurationMs([1, 4, 10])).not.toBe(averageDurationMs([1, 4, 10]));
  });

  it('even counts take the mean of the two middle values', () => {
    expect(medianDurationMs([3, 1])).toBe(2);
    expect(medianDurationMs([10, 4, 1, 7])).toBe(5.5);
    expect(medianDurationMs([8, 2, 6, 4])).toBe(5);
  });

  it('does not reorder the caller array', () => {
    const values = [10, 1, 4];
    medianDurationMs(values);
    expect(values).toEqual([10, 1, 4]);
  });
});

// Managed outcome samples (6B): computed only from attempt/delivery
// facts (run intervals and states, order timestamps, paired work
// events) — never from the issue's current assignee or first-done
// proxy. The brief fixture: execution 5m, decision wait 20m,
// execution 10m, owner review wait 30m, acceptance; unpriced runs.
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

function briefFixture(): ManagedCycleFacts {
  return {
    issueId: 1,
    orders: [
      {
        id: 1, issueId: 1, state: 'accepted',
        approvedAtMs: T0, submittedAtMs: T0 + 35 * MIN,
        acceptedAtMs: T0 + 65 * MIN, endedAtMs: T0 + 65 * MIN,
      },
    ],
    runs: [
      {
        id: 1, orderId: 1, state: 'waiting_answer',
        startedAtMs: T0, finishedAtMs: T0 + 5 * MIN, expiresAtMs: T0 + 15 * MIN,
        costMicros: null, currency: null, agentId: 7, agentDisplayName: 'Agent A',
      },
      {
        id: 2, orderId: 1, state: 'succeeded',
        startedAtMs: T0 + 25 * MIN, finishedAtMs: T0 + 35 * MIN, expiresAtMs: T0 + 40 * MIN,
        costMicros: null, currency: null, agentId: 7, agentDisplayName: 'Agent A',
      },
    ],
    events: [
      { kind: 'order_approved', atMs: T0, orderId: 1, runId: null, questionId: null, supersedesOrderId: null, actorKind: 'user' },
      { kind: 'run_started', atMs: T0, orderId: 1, runId: 1, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'question_opened', atMs: T0 + 5 * MIN, orderId: 1, runId: 1, questionId: 9, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'question_answered', atMs: T0 + 25 * MIN, orderId: 1, runId: 1, questionId: 9, supersedesOrderId: null, actorKind: 'user' },
      { kind: 'run_started', atMs: T0 + 25 * MIN, orderId: 1, runId: 2, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'delivery_submitted', atMs: T0 + 35 * MIN, orderId: 1, runId: 2, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'order_accepted', atMs: T0 + 65 * MIN, orderId: 1, runId: 2, questionId: null, supersedesOrderId: null, actorKind: 'user' },
    ],
    questions: [
      {
        id: 9, runId: 1, createdAtMs: T0 + 5 * MIN, answeredAtMs: T0 + 25 * MIN,
        answeredByKind: 'user', status: 'answered',
      },
    ],
    reopenTimesMs: [],
  };
}

describe('summarizeManagedCycle', () => {
  it('brief fixture: active 15m, answer wait 20m, review wait 30m, unpriced cost is null', () => {
    const sample = summarizeManagedCycle(briefFixture(), T0 + 8 * DAY);
    expect(sample.activeMs).toBe(15 * MIN);
    expect(sample.answerWaitMs).toBe(20 * MIN);
    expect(sample.reviewWaitMs).toBe(30 * MIN);
    expect(sample.queueWaitMs).toBe(0);
    expect(sample.costMicros).toBeNull();
    expect(sample.costCurrency).toBeNull();
    expect(sample.pricedRunCount).toBe(0);
    expect(sample.runCount).toBe(2);
    // The question attempt counts as an additional attempt, so this is
    // not first pass; the owner answer is an intervention.
    expect(sample.firstPass).toBe(false);
    expect(sample.hasRevision).toBe(false);
    expect(sample.intervention).toBe(true);
    expect(sample.reopenedWithinSevenDays).toBe(false);
    expect(sample.acceptedAtMs).toBe(T0 + 65 * MIN);
  });

  it('single priced successful attempt is first pass with summed cost', () => {
    const facts = briefFixture();
    facts.runs = [
      {
        id: 2, orderId: 1, state: 'succeeded',
        startedAtMs: T0, finishedAtMs: T0 + 10 * MIN, expiresAtMs: T0 + 15 * MIN,
        costMicros: 2500, currency: 'USD', agentId: 7, agentDisplayName: 'Agent A',
      },
    ];
    facts.events = facts.events.filter(
      (e) => e.kind === 'order_approved' || e.kind === 'order_accepted'
        || e.runId === 2,
    );
    facts.questions = [];
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    expect(sample.firstPass).toBe(true);
    expect(sample.intervention).toBe(false);
    expect(sample.activeMs).toBe(10 * MIN);
    expect(sample.answerWaitMs).toBeNull();
    expect(sample.costMicros).toBe(2500);
    expect(sample.costCurrency).toBe('USD');
    expect(sample.pricedRunCount).toBe(1);
  });

  it('expired intervals are lease-bounded estimates, not elapsed wall time', () => {
    const facts = briefFixture();
    facts.runs[0] = {
      ...facts.runs[0],
      state: 'expired',
      finishedAtMs: T0 + 30 * MIN,
      expiresAtMs: T0 + 15 * MIN,
    };
    facts.events = facts.events.filter((e) => e.kind !== 'question_opened' && e.kind !== 'question_answered');
    facts.questions = [];
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    // Expired run contributes expiresAt-startedAt (15m), not 30m.
    expect(sample.activeMs).toBe(25 * MIN);
    expect(sample.activeEstimatedMs).toBe(15 * MIN);
    expect(sample.hasFailureOrExpiry).toBe(true);
    expect(sample.firstPass).toBe(false);
  });

  it('mixed currencies never collapse into one costMicros total', () => {
    const facts = briefFixture();
    facts.runs[0] = { ...facts.runs[0], costMicros: 1000, currency: 'USD' };
    facts.runs[1] = { ...facts.runs[1], costMicros: 2000, currency: 'EUR' };
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    expect(sample.costMicros).toBeNull();
    expect(sample.costCurrency).toBeNull();
    expect(sample.pricedRunCount).toBe(2);
    expect(sample.costCurrencies).toEqual(['EUR', 'USD']);
  });

  it('a factory system repair is rework and not intervention', () => {
    const facts = briefFixture();
    facts.runs = [
      {
        id: 2, orderId: 1, state: 'succeeded',
        startedAtMs: T0, finishedAtMs: T0 + 10 * MIN, expiresAtMs: T0 + 15 * MIN,
        costMicros: null, currency: null, agentId: 7, agentDisplayName: 'Agent A',
      },
      {
        id: 3, orderId: 2, state: 'succeeded',
        startedAtMs: T0 + 20 * MIN, finishedAtMs: T0 + 30 * MIN, expiresAtMs: T0 + 35 * MIN,
        costMicros: null, currency: null, agentId: 7, agentDisplayName: 'Agent A',
      },
    ];
    facts.orders[0] = {
      ...facts.orders[0],
      state: 'superseded',
      submittedAtMs: T0 + 10 * MIN,
      acceptedAtMs: null,
      endedAtMs: T0 + 20 * MIN,
    };
    facts.orders.push({
      id: 2, issueId: 1, state: 'accepted',
      approvedAtMs: T0 + 20 * MIN, submittedAtMs: T0 + 30 * MIN,
      acceptedAtMs: T0 + 40 * MIN, endedAtMs: T0 + 40 * MIN,
    });
    facts.events = [
      { kind: 'order_approved', atMs: T0, orderId: 1, runId: null, questionId: null, supersedesOrderId: null, actorKind: 'user' },
      { kind: 'run_started', atMs: T0, orderId: 1, runId: 2, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'delivery_submitted', atMs: T0 + 10 * MIN, orderId: 1, runId: 2, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'order_approved', atMs: T0 + 20 * MIN, orderId: 2, runId: null, questionId: null, supersedesOrderId: 1, actorKind: 'system' },
      { kind: 'run_started', atMs: T0 + 20 * MIN, orderId: 2, runId: 3, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'delivery_submitted', atMs: T0 + 30 * MIN, orderId: 2, runId: 3, questionId: null, supersedesOrderId: null, actorKind: 'agent' },
      { kind: 'order_accepted', atMs: T0 + 40 * MIN, orderId: 2, runId: 3, questionId: null, supersedesOrderId: null, actorKind: 'user' },
    ];
    facts.questions = [];
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    expect(sample.hasRevision).toBe(true);
    expect(sample.firstPass).toBe(false);
    expect(sample.intervention).toBe(false);
  });

  it('a revision in the cycle marks rework and intervention, never first pass', () => {
    const facts = briefFixture();
    facts.orders.push({
      id: 2, issueId: 1, state: 'accepted',
      approvedAtMs: T0 + 40 * MIN, submittedAtMs: T0 + 50 * MIN,
      acceptedAtMs: T0 + 65 * MIN, endedAtMs: T0 + 65 * MIN,
    });
    facts.orders[0] = { ...facts.orders[0], state: 'superseded', acceptedAtMs: null };
    facts.events.push({
      kind: 'order_approved', atMs: T0 + 40 * MIN, orderId: 2, runId: null,
      questionId: null, supersedesOrderId: 1, actorKind: 'user',
    });
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    expect(sample.hasRevision).toBe(true);
    expect(sample.firstPass).toBe(false);
    expect(sample.intervention).toBe(true);
  });

  it('reopen is null until seven days of follow-up have elapsed', () => {
    const facts = briefFixture();
    facts.reopenTimesMs = [T0 + 65 * MIN + 3 * DAY];
    expect(
      summarizeManagedCycle(facts, T0 + 65 * MIN + 2 * DAY).reopenedWithinSevenDays,
    ).toBeNull();
    expect(
      summarizeManagedCycle(facts, T0 + 65 * MIN + 8 * DAY).reopenedWithinSevenDays,
    ).toBe(true);
  });

  it('answer wait falls back per question: paired events for one, timestamps for an unpaired one (M1)', () => {
    const facts = briefFixture();
    // Second answered question with NO paired events: its wait must
    // come from createdAt -> answeredAt (15m) and ADD to the paired
    // 20m wait, not be dropped because a pair exists elsewhere.
    facts.questions.push({
      id: 10, runId: 2, createdAtMs: T0 + 100 * MIN,
      answeredAtMs: T0 + 115 * MIN, answeredByKind: 'user', status: 'answered',
    });
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    expect(sample.answerWaitMs).toBe(35 * MIN);
  });

  it('a cycle with a still-running attempt has no active-time sample', () => {
    const facts = briefFixture();
    facts.runs[1] = { ...facts.runs[1], state: 'running', finishedAtMs: null };
    const sample = summarizeManagedCycle(facts, T0 + 8 * DAY);
    expect(sample.activeMs).toBeNull();
  });
});
