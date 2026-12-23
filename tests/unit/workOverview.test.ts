import { describe, it, expect } from 'vitest';
import {
  RECENTLY_ACCEPTED_WINDOW_MS,
  WORK_OVERVIEW_SECTION_LIMIT,
  classifyWorkOverviewItem,
  paginateWorkOverviewSection,
  type WorkOverviewFacts,
} from '../../src/server/services/workOverview.js';
import {
  workItemActionLabel,
  workItemKindLabel,
  workSectionTitle,
} from '../../src/web/lib/workOverview.js';
import type { WorkOverviewItem } from '../../src/shared/contracts.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');

function facts(patch: Partial<WorkOverviewFacts> = {}): WorkOverviewFacts {
  return {
    now: NOW,
    issue: {
      id: 1,
      key: 'IS-1',
      title: 'Task',
      status: 'todo',
      priority: 'none',
      assigneeKind: 'agent',
      scopeVersion: 1,
      startMode: 'autonomous',
    },
    project: { id: 1, keyPrefix: 'IS', executionMode: 'managed', onPrMerged: 'review' },
    order: {
      id: 10,
      state: 'queued',
      kind: 'research',
      scopeVersion: 1,
      snapshot: {
        criteria: [{ id: 'c1', text: 'Works' }],
        requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
        allowedRepositoryIds: [],
        requiresHumanReview: true,
      },
      holdReason: null,
      retryAt: null,
      approvedAt: new Date(NOW.getTime() - 60_000),
      submittedAt: null,
      acceptedAt: null,
    },
    run: null,
    openQuestion: null,
    delivery: null,
    manualBlockedReasons: null,
    unmetPredecessors: [],
    duplicateOf: null,
    missingRepositoryIds: [],
    hasFactoryProfile: true,
    ...patch,
  };
}

describe('classifyWorkOverviewItem', () => {
  it('prioritizes an open question over every other fact', () => {
    const order = facts().order!;
    const result = classifyWorkOverviewItem(
      facts({
        order: { ...order, state: 'waiting_answer' },
        openQuestion: { id: 5, questionMd: 'Which one?', runId: 7 },
        issue: { ...facts().issue, status: 'blocked' },
      }),
    );
    expect(result?.section).toBe('needsAttention');
    expect(result?.attentionKind).toBe('open_question');
    expect(result?.summary).toContain('owner');
    expect(result?.summary).toContain('Which one?');
  });

  it('classifies held orders with their hold reason', () => {
    const order = facts().order!;
    const result = classifyWorkOverviewItem(
      facts({ order: { ...order, state: 'held', holdReason: 'human_stop' } }),
    );
    expect(result?.attentionKind).toBe('held');
    expect(result?.blocker).toContain('human_stop');
  });

  it('surfaces factory cycle-cap and inconclusive holds as needsAttention blockers', () => {
    const order = facts().order!;
    const cap = classifyWorkOverviewItem(
      facts({
        issue: { ...facts().issue, status: 'review' },
        order: { ...order, state: 'held', holdReason: 'factory_cycle_cap' },
      }),
    );
    expect(cap?.section).toBe('needsAttention');
    expect(cap?.attentionKind).toBe('held');
    expect(cap?.blocker).toBe('factory_cycle_cap');

    const inconclusive = classifyWorkOverviewItem(
      facts({
        issue: { ...facts().issue, status: 'review' },
        order: { ...order, state: 'held', holdReason: 'factory_review_inconclusive' },
      }),
    );
    expect(inconclusive?.section).toBe('needsAttention');
    expect(inconclusive?.attentionKind).toBe('held');
    expect(inconclusive?.blocker).toBe('factory_review_inconclusive');
  });

  it('labels a context-budget hold honestly instead of the raw code alone', () => {
    const order = facts().order!;
    const result = classifyWorkOverviewItem(
      facts({ order: { ...order, state: 'held', holdReason: 'context_budget_exceeded' } }),
    );
    expect(result?.section).toBe('needsAttention');
    expect(result?.attentionKind).toBe('held');
    expect(result?.summary).toContain('24 KiB');
    expect(result?.summary).toContain('consolidate');
    expect(result?.blocker).toBe('context_budget_exceeded');
  });

  it('treats an expired-by-clock live run as attention, not running', () => {
    const order = facts().order!;
    const result = classifyWorkOverviewItem(
      facts({
        order: { ...order, state: 'running' },
        run: {
          id: 3,
          attempt: 2,
          state: 'running',
          agentDisplayName: 'Runner',
          startedAt: NOW,
          heartbeatAt: NOW,
          expiresAt: new Date(NOW.getTime() - 1_000),
        },
      }),
    );
    expect(result?.section).toBe('needsAttention');
    expect(result?.attentionKind).toBe('expired_run');
  });

  it('names failing criteria for failed evidence and owner review otherwise', () => {
    const order = facts().order!;
    const submitted = { ...order, state: 'submitted' as const };
    const delivery = {
      id: 9,
      checks: [{ criterionId: 'c1', result: 'fail' as const, evidence: 'nope' }],
      artifacts: [{ role: 'report', kind: 'report' as const, value: 'x' }],
    };
    const failed = classifyWorkOverviewItem(
      facts({
        order: submitted,
        delivery,
        manualBlockedReasons: ['checks_not_passing'],
      }),
    );
    expect(failed?.attentionKind).toBe('failed_evidence');
    expect(failed?.blocker).toContain('c1');

    const review = classifyWorkOverviewItem(
      facts({ order: submitted, delivery, manualBlockedReasons: [] }),
    );
    expect(review?.section).toBe('needsAttention');
    expect(review?.attentionKind).toBe('owner_review');

    const waiting = classifyWorkOverviewItem(
      facts({
        order: submitted,
        delivery,
        manualBlockedReasons: ['required_pr_unverified'],
      }),
    );
    expect(waiting?.section).toBe('delivered');
    expect(waiting?.attentionKind).toBeNull();
  });

  it('never classifies a submitted review order as awaiting owner acceptance (Fix D I6)', () => {
    const order = facts().order!;
    const result = classifyWorkOverviewItem(
      facts({
        order: { ...order, state: 'submitted', kind: 'review' },
        issue: { ...facts().issue, status: 'review' },
        delivery: {
          id: 9,
          checks: [{ criterionId: 'c1', result: 'pass' as const, evidence: 'ok' }],
          artifacts: [{ role: 'verdict', kind: 'report' as const, value: '{}' }],
        },
        manualBlockedReasons: [],
      }),
    );
    expect(result).toBeNull();
  });

  it('classifies a live run as running and eligible queued work as ready', () => {
    const order = facts().order!;
    const running = classifyWorkOverviewItem(
      facts({
        order: { ...order, state: 'running' },
        run: {
          id: 3,
          attempt: 1,
          state: 'running',
          agentDisplayName: 'Runner',
          startedAt: NOW,
          heartbeatAt: NOW,
          expiresAt: new Date(NOW.getTime() + 60_000),
        },
      }),
    );
    expect(running?.section).toBe('running');
    expect(classifyWorkOverviewItem(facts())?.section).toBe('ready');
    expect(
      classifyWorkOverviewItem(
        facts({ issue: { ...facts().issue, status: 'backlog' } }),
      )?.section,
    ).toBe('ready');
  });

  it('never labels dependency-blocked, duplicate, missing-repo or cooling-down work ready', () => {
    const dep = classifyWorkOverviewItem(
      facts({
        unmetPredecessors: [{ id: 2, key: 'IS-2', title: 'Pred', status: 'todo' }],
      }),
    );
    expect(dep?.section).toBe('needsAttention');
    expect(dep?.attentionKind).toBe('dependency_waiting');
    expect(dep?.blocker).toContain('IS-2');

    const dup = classifyWorkOverviewItem(
      facts({ duplicateOf: { id: 2, key: 'IS-2', title: 'Canon', status: 'todo' } }),
    );
    expect(dup?.attentionKind).toBe('duplicate_of');

    const missing = classifyWorkOverviewItem(facts({ missingRepositoryIds: [7] }));
    expect(missing?.attentionKind).toBe('missing_repository');
    expect(missing?.blocker).toContain('7');

    const order = facts().order!;
    const cooling = classifyWorkOverviewItem(
      facts({
        order: {
          ...order,
          state: 'retry_wait',
          retryAt: new Date(NOW.getTime() + 60_000),
        },
      }),
    );
    expect(cooling?.attentionKind).toBe('retry_cooldown');

    const limited = classifyWorkOverviewItem(
      facts({
        order: { ...order, state: 'retry_wait', retryAt: new Date(NOW.getTime() + 60_000) },
        run: {
          id: 3,
          attempt: 1,
          state: 'released',
          failureCode: 'usage_limit',
          agentDisplayName: 'Runner',
          startedAt: NOW,
          heartbeatAt: NOW,
          expiresAt: null,
        },
      }),
    );
    expect(limited?.summary).toContain('account limit');
    expect(limited?.summary).not.toContain('failure');

    const due = classifyWorkOverviewItem(
      facts({
        order: { ...order, state: 'retry_wait', retryAt: new Date(NOW.getTime() - 60_000) },
      }),
    );
    expect(due?.section).toBe('ready');
  });

  it('routes an over-budget mandatory context to a budget hold, never ready', () => {
    const hold = classifyWorkOverviewItem(
      facts({
        contextBudget: { exceeds: true, mandatoryBytes: 30_000, budgetBytes: 24 * 1024 },
      }),
    );
    expect(hold?.section).toBe('needsAttention');
    expect(hold?.attentionKind).toBe('context_budget_hold');
    expect(hold?.summary).toContain('consolidate with owner');
    expect(hold?.blocker).toContain('30000');

    const fits = classifyWorkOverviewItem(
      facts({
        contextBudget: { exceeds: false, mandatoryBytes: 1_000, budgetBytes: 24 * 1024 },
      }),
    );
    expect(fits?.section).toBe('ready');
  });

  it('does not treat an unapproved autonomous issue as missing a factory profile', () => {
    expect(
      classifyWorkOverviewItem(
        facts({
          order: null,
          issue: { ...facts().issue, status: 'backlog', startMode: 'autonomous' },
          hasFactoryProfile: false,
        }),
      ),
    ).toBeNull();
    expect(
      classifyWorkOverviewItem(
        facts({
          order: null,
          issue: { ...facts().issue, status: 'backlog', startMode: 'human_gated' },
          hasFactoryProfile: false,
        }),
      ),
    ).toBeNull();
  });

  it('excludes paused, stale-scope handled, non-todo-agent and old accepted work', () => {
    expect(
      classifyWorkOverviewItem(
        facts({ project: { ...facts().project, executionMode: 'paused' } }),
      ),
    ).toBeNull();
    const staleScope = classifyWorkOverviewItem(
      facts({ order: { ...facts().order!, scopeVersion: 3 } }),
    );
    expect(staleScope?.attentionKind).toBe('scope_changed');

    const order = facts().order!;
    const accepted = { ...order, state: 'accepted' as const };
    const recent = classifyWorkOverviewItem(
      facts({
        order: {
          ...accepted,
          acceptedAt: new Date(NOW.getTime() - RECENTLY_ACCEPTED_WINDOW_MS + 1_000),
        },
        issue: { ...facts().issue, status: 'done' },
      }),
    );
    expect(recent?.section).toBe('recentlyAccepted');
    const old = classifyWorkOverviewItem(
      facts({
        order: {
          ...accepted,
          acceptedAt: new Date(NOW.getTime() - RECENTLY_ACCEPTED_WINDOW_MS - 1_000),
        },
        issue: { ...facts().issue, status: 'done' },
      }),
    );
    expect(old).toBeNull();
  });
});

describe('paginateWorkOverviewSection', () => {
  it('bounds pages, reports totals and the next offset', () => {
    const rows = Array.from({ length: 30 }, (_, i) => i);
    const first = paginateWorkOverviewSection(rows, 0, WORK_OVERVIEW_SECTION_LIMIT);
    expect(first.items).toHaveLength(25);
    expect(first.total).toBe(30);
    expect(first.nextOffset).toBe(25);
    const second = paginateWorkOverviewSection(rows, 25, WORK_OVERVIEW_SECTION_LIMIT);
    expect(second.items).toEqual([25, 26, 27, 28, 29]);
    expect(second.nextOffset).toBeNull();
    expect(paginateWorkOverviewSection(rows, 99, 25)).toEqual({
      items: [],
      total: 30,
      nextOffset: null,
    });
  });
});

describe('web work overview labels', () => {
  const item = (patch: Partial<WorkOverviewItem>): WorkOverviewItem =>
    ({
      issueId: 1,
      issueKey: 'IS-1',
      title: 'Task',
      status: 'todo',
      priority: 'none',
      projectId: 1,
      projectKeyPrefix: 'IS',
      executionMode: 'managed',
      section: 'ready',
      attentionKind: null,
      summary: 'Ready',
      blocker: null,
      order: null,
      run: null,
      question: null,
      delivery: null,
      criteria: [],
      dependencies: [],
      duplicateOf: null,
      ...patch,
    }) as WorkOverviewItem;

  it('titles every section', () => {
    expect(workSectionTitle('needsAttention')).toContain('attention');
    expect(workSectionTitle('running')).toBe('Running');
    expect(workSectionTitle('recentlyAccepted')).toContain('accepted');
  });

  it('routes each kind to its authoritative detail action label', () => {
    expect(workItemActionLabel(item({ section: 'needsAttention', attentionKind: 'open_question' }))).toBe(
      'Answer question',
    );
    expect(workItemActionLabel(item({ section: 'needsAttention', attentionKind: 'owner_review' }))).toBe(
      'Review delivery',
    );
    expect(workItemActionLabel(item({ section: 'needsAttention', attentionKind: 'failed_evidence' }))).toBe(
      'Review delivery',
    );
    expect(workItemActionLabel(item({ section: 'needsAttention', attentionKind: 'held' }))).toBe(
      'Open issue',
    );
    expect(
      workItemActionLabel(
        item({ section: 'needsAttention', attentionKind: 'context_budget_hold' }),
      ),
    ).toBe('Open issue');
    expect(
      workItemKindLabel(
        item({
          section: 'needsAttention',
          attentionKind: 'held',
          blocker: 'context_budget_exceeded',
        }),
      ),
    ).toBe('Context too large — shorten the issue');
    expect(workItemKindLabel(item({ section: 'needsAttention', attentionKind: 'held' }))).toBe(
      'On hold',
    );
    expect(
      workItemKindLabel(
        item({ section: 'needsAttention', attentionKind: 'missing_factory_profile' }),
      ),
    ).toBe('Project setup incomplete');
    expect(workItemActionLabel(item({ section: 'ready' }))).toBe('Open issue');
    expect(workItemActionLabel(item({ section: 'delivered' }))).toBe('Open delivery');
  });
});
