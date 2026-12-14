import { describe, it, expect } from 'vitest';
import {
  inboxGroupFor,
  snoozeUntilForPreset,
} from '../../src/server/services/inbox.js';
import type { InboxEventKind, IssueStatus } from '../../src/shared/contracts.js';

const NOW = new Date('2026-12-14T09:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

describe('snoozeUntilForPreset', () => {
  it("'tomorrow' snoozes until 24h from now", () => {
    expect(snoozeUntilForPreset('tomorrow', NOW).getTime()).toBe(NOW.getTime() + DAY_MS);
  });

  it("'next_week' snoozes until 7 days from now", () => {
    expect(snoozeUntilForPreset('next_week', NOW).getTime()).toBe(NOW.getTime() + 7 * DAY_MS);
  });
});

describe('inboxGroupFor', () => {
  it('pr_merged and agent_completion always land in needs_review', () => {
    for (const status of ['backlog', 'in_progress', 'done'] as IssueStatus[]) {
      expect(inboxGroupFor('pr_merged', status)).toBe('needs_review');
      expect(inboxGroupFor('agent_completion', status)).toBe('needs_review');
    }
  });

  it('any event on an issue currently in review lands in needs_review', () => {
    const kinds: InboxEventKind[] = [
      'agent_comment',
      'agent_claimed',
      'agent_status_changed',
      'pr_linked',
      'issue_created',
    ];
    for (const kind of kinds) {
      expect(inboxGroupFor(kind, 'review')).toBe('needs_review');
    }
  });

  it('everything else is an other update', () => {
    expect(inboxGroupFor('agent_comment', 'backlog')).toBe('other');
    expect(inboxGroupFor('agent_claimed', 'in_progress')).toBe('other');
    expect(inboxGroupFor('pr_linked', 'todo')).toBe('other');
    expect(inboxGroupFor('issue_created', 'backlog')).toBe('other');
    expect(inboxGroupFor('agent_status_changed', 'blocked')).toBe('other');
  });
});
