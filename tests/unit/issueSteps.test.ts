import { describe, expect, it } from 'vitest';
import { nextStepKey } from '../../src/server/lib/issueSteps.js';
import { stepNeedsOwner } from '../../src/web/lib/issueSteps.js';
import type { WorkIssueStep } from '../../src/shared/contracts.js';

function step(overrides: Partial<WorkIssueStep> = {}): WorkIssueStep {
  return {
    id: 2,
    key: 'TB-55-Q1',
    kind: 'qa_step',
    title: 'QA: TB-55',
    status: 'todo',
    orderId: 9,
    orderState: 'queued',
    holdReason: null,
    agentDisplayName: null,
    runState: null,
    runExpired: false,
    openQuestion: null,
    review: null,
    qa: { summary: null, checks: [], level: 'full' },
    followups: [],
    ...overrides,
  };
}

describe('nextStepKey', () => {
  it('starts at 1 and never reuses a number', () => {
    expect(nextStepKey('TB-55', 'review_step', [])).toBe('TB-55-R1');
    expect(nextStepKey('TB-55', 'review_step', ['TB-55-R1'])).toBe('TB-55-R2');
    expect(nextStepKey('TB-55', 'qa_step', ['TB-55-Q1'])).toBe('TB-55-Q2');
  });

  it('counts old numeric step keys so the next derived key does not collide', () => {
    expect(nextStepKey('TB-55', 'review_step', ['TB-56'])).toBe('TB-55-R2');
  });
});

describe('stepNeedsOwner', () => {
  it('offers controls for a live QA order, a hold, and a clock-expired run', () => {
    expect(stepNeedsOwner(step())).toBe(true);
    expect(stepNeedsOwner(step({ orderState: 'held', holdReason: 'deploy_not_observed' }))).toBe(
      true,
    );
    expect(
      stepNeedsOwner(
        step({
          kind: 'review_step',
          key: 'TB-55-R1',
          orderState: 'running',
          runState: 'running',
          runExpired: true,
          qa: null,
          review: { state: 'pending', verdict: null, summary: null, findings: [] },
        }),
      ),
    ).toBe(true);
  });

  it('leaves a healthy pending review and a finished step without extra controls', () => {
    expect(
      stepNeedsOwner(
        step({
          kind: 'review_step',
          key: 'TB-55-R1',
          orderState: 'running',
          runState: 'running',
          qa: null,
          review: { state: 'pending', verdict: null, summary: null, findings: [] },
        }),
      ),
    ).toBe(false);
    expect(stepNeedsOwner(step({ orderState: 'accepted', status: 'done' }))).toBe(false);
  });
});
