import { describe, expect, it } from 'vitest';
import { autoQueueBlockedReasonText } from '../../src/server/services/autoQueue.js';

describe('auto-queue blocked reasons', () => {
  it('names keys and tells a cancelled issue to return to Backlog', () => {
    expect(autoQueueBlockedReasonText({ kind: 'unfinished_prerequisites', keys: ['TB-1', 'TB-2'] })).toContain(
      'TB-1, TB-2',
    );
    expect(autoQueueBlockedReasonText({ kind: 'duplicate', key: 'TB-3' })).toContain('TB-3');
    expect(autoQueueBlockedReasonText({ kind: 'wrong_status', status: 'cancelled' })).toBe(
      'Move this issue to Backlog first.',
    );
    expect(autoQueueBlockedReasonText({ kind: 'project_paused' })).toMatch(/paused/);
  });

  it('words a wrong status with a readable name', () => {
    expect(autoQueueBlockedReasonText({ kind: 'wrong_status', status: 'in_progress' })).toBe(
      'Cannot queue: this issue is in progress.',
    );
    expect(autoQueueBlockedReasonText({ kind: 'wrong_status', status: 'todo' })).toBe(
      'Cannot queue: this issue is to do.',
    );
    for (const status of ['backlog', 'todo', 'in_progress', 'blocked', 'review', 'done'] as const) {
      const text = autoQueueBlockedReasonText({ kind: 'wrong_status', status });
      expect(text).not.toContain('_');
      if (status === 'todo' || status === 'in_progress') {
        expect(text).not.toContain(status);
      }
    }
  });
});
