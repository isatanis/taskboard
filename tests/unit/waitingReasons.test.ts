import { describe, expect, it } from 'vitest';
import {
  RUNNER_OFFLINE_AFTER_MS,
  waitingReason,
  type WaitingAgentFacts,
  type WaitingFacts,
} from '../../src/server/services/waitingReasons.js';
import type { AgentRow } from '../../src/server/services/workQueue.js';
import { waitingSentence } from '../../src/web/lib/waitingSentence.js';

const NOW = new Date('2026-01-01T12:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);

function agent(
  row: Partial<AgentRow> = {},
  facts: Partial<Omit<WaitingAgentFacts, 'agent'>> = {},
): WaitingAgentFacts {
  return {
    agent: {
      id: 1,
      tokenId: 10,
      enabled: true,
      capacity: 1,
      allowedProjectIds: [1],
      allowedRepositoryIds: [],
      capabilityLabels: [],
      modelProfile: null,
      factoryRole: null,
      pauseReason: null,
      pausedUntil: null,
      ...row,
    } as AgentRow,
    lastUsedAt: later(-20_000),
    tokenRevoked: false,
    running: 0,
    ...facts,
  };
}

function facts(over: Partial<WaitingFacts> = {}, order: Partial<WaitingFacts['order']> = {}): WaitingFacts {
  return {
    now: NOW,
    projectId: 1,
    projectPaused: false,
    scopeVersion: 1,
    order: {
      kind: 'implement',
      state: 'queued',
      scopeVersion: 1,
      retryAt: null,
      snapshot: { allowedRepositoryIds: [], requiredCapabilities: [] } as never,
      ...order,
    },
    unmetPredecessors: [],
    duplicateOfKey: null,
    repositoryMissing: false,
    review: null,
    agents: [agent()],
    ...over,
  };
}

const paused = (ms: number, cause: 'usage_cap' | 'account_limit' = 'usage_cap') =>
  agent({ pauseReason: cause, pausedUntil: later(ms) });
const silent = agent({}, { lastUsedAt: later(-RUNNER_OFFLINE_AFTER_MS - 1) });
const full = agent({}, { running: 1 });

describe('waitingReason', () => {
  it('is null while a matching agent is free and checking in', () => {
    expect(waitingReason(facts())).toBeNull();
    const atThreshold = agent({}, { lastUsedAt: later(-RUNNER_OFFLINE_AFTER_MS) });
    expect(waitingReason(facts({ agents: [atThreshold] }))).toBeNull();
    expect(waitingReason(facts({ agents: [silent, full, agent({ id: 2 })] }))).toBeNull();
  });

  it('orders what only the owner can change before what agents are doing', () => {
    const all: Partial<WaitingFacts> = {
      projectPaused: true,
      unmetPredecessors: [{ key: 'IS-1', status: 'in_progress' }],
      duplicateOfKey: 'IS-2',
      repositoryMissing: true,
      agents: [],
    };
    const order = { scopeVersion: 0, state: 'retry_wait', retryAt: later(60_000) };
    const kind = (over: Partial<WaitingFacts>) => waitingReason(facts(over, order))?.kind;
    expect(kind(all)).toBe('project_paused');
    all.projectPaused = false;
    expect(kind(all)).toBe('prerequisites');
    all.unmetPredecessors = [];
    expect(kind(all)).toBe('duplicate');
    all.duplicateOfKey = null;
    expect(kind(all)).toBe('scope_changed');
    order.scopeVersion = 1;
    expect(kind(all)).toBe('missing_repository');
    all.repositoryMissing = false;
    expect(kind(all)).toBe('retry_wait');
    order.retryAt = later(-1);
    expect(kind(all)).toBe('no_agent');
  });

  it('ignores disabled, revoked, other-project and non-matching agents', () => {
    const none = [
      agent({ enabled: false }),
      agent({}, { tokenRevoked: true }),
      agent({ allowedProjectIds: [2] }),
      agent({ factoryRole: 'qa' }),
    ];
    expect(waitingReason(facts({ agents: none }))).toEqual({ kind: 'no_agent' });
  });

  it('excludes the implementer of a review by agent or token', () => {
    const review = { implementerAgentId: 1, implementerTokenId: 10 };
    expect(waitingReason(facts({ review }, { kind: 'review' }))).toEqual({ kind: 'no_reviewer' });
    const other = agent({ id: 2, tokenId: 20 });
    expect(waitingReason(facts({ review, agents: [agent(), other] }, { kind: 'review' }))).toBeNull();
  });

  it('prefers busy over paused over offline', () => {
    const of = (agents: WaitingAgentFacts[]) => waitingReason(facts({ agents }))?.kind;
    expect(of([silent, paused(60_000), full])).toBe('busy');
    expect(of([silent, paused(60_000)])).toBe('paused');
    expect(of([silent])).toBe('offline');
    expect(of([agent({}, { lastUsedAt: null })])).toBe('offline');
  });

  it('reports the earliest resume, keeps a silent paused runner paused, and drops an expired pause', () => {
    expect(
      waitingReason(facts({ agents: [paused(90_000), paused(60_000, 'account_limit')] })),
    ).toEqual({ kind: 'paused', cause: 'account_limit', until: later(60_000).toISOString() });
    const quiet = paused(3_600_000);
    quiet.lastUsedAt = later(-RUNNER_OFFLINE_AFTER_MS * 2);
    expect(waitingReason(facts({ agents: [quiet] }))?.kind).toBe('paused');
    expect(waitingReason(facts({ agents: [paused(-1)] }))).toBeNull();
  });
});

describe('waitingSentence', () => {
  const at = () => 'TIME';

  it('words each reason, with status labels and local times', () => {
    expect(
      waitingSentence({
        kind: 'prerequisites',
        issues: [
          { key: 'IS-1', status: 'in_progress' },
          { key: 'IS-2', status: 'backlog' },
        ],
      }),
    ).toBe('Waiting for IS-1 (In progress) and IS-2 (Backlog) to be done.');
    expect(waitingSentence({ kind: 'paused', cause: 'usage_cap', until: 'x' }, at)).toBe(
      "The agent's runner reached its usage cap and resumes at TIME.",
    );
    expect(waitingSentence({ kind: 'paused', cause: 'account_limit', until: 'x' }, at)).toBe(
      "The agent's account hit its limit; the runner resumes at TIME.",
    );
    expect(waitingSentence({ kind: 'busy' })).toBe('All matching agents are busy.');
    expect(waitingSentence({ kind: 'offline' })).toBe(
      'No matching agent has checked in for over 15 minutes.',
    );
    expect(waitingSentence({ kind: 'no_agent' })).toBe('No enabled agent matches this work.');
  });

  it('formats a time in the reader locale by default', () => {
    const until = '2026-12-23T17:21:22.163Z';
    expect(waitingSentence({ kind: 'retry_wait', until })).toBe(
      `The next attempt can start after ${new Date(until).toLocaleString()}.`,
    );
  });
});
