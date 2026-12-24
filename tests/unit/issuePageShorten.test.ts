import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TimelineItem, WorkIssueViewResponse } from '../../src/shared/contracts.js';
import Timeline from '../../src/web/components/Timeline.js';
import {
  collapseAcceptedEvidence,
  DeliveryEvidence,
  IndependentReviewSection,
} from '../../src/web/components/WorkControls.js';

function comment(id: number, body = `Comment ${String(id)}`): TimelineItem {
  return {
    kind: 'comment',
    comment: {
      id,
      issueId: 1,
      authorKind: 'user',
      bodyMd: body,
      createdAt: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
      updatedAt: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
    },
  };
}

function activity(id: number): TimelineItem {
  return {
    kind: 'activity',
    activity: {
      id,
      issueId: 1,
      kind: 'created',
      actorKind: 'user',
      payload: {},
      createdAt: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
      updatedAt: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
    },
  };
}

function statusChanged(
  id: number,
  payload: Record<string, unknown>,
  actorKind: 'user' | 'agent' | 'github' | 'system' = 'system',
): TimelineItem {
  return {
    kind: 'activity',
    activity: {
      id,
      issueId: 1,
      kind: 'status_changed',
      actorKind,
      payload,
      createdAt: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
      updatedAt: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
    },
  };
}

function timelineHtml(items: TimelineItem[], hash = ''): string {
  return renderToStaticMarkup(createElement(Timeline, { items, hash }));
}

const delivery = {
  id: 9,
  runId: 3,
  orderId: 4,
  scopeVersion: 1,
  summary: 'Shipped the shorter issue page.',
  checks: [
    { criterionId: 'c1', result: 'pass' as const, evidence: 'Timeline collapses after 15 entries.' },
    { criterionId: 'c2', result: 'pass' as const, evidence: 'Accepted evidence is folded.' },
  ],
  artifacts: [
    {
      role: 'pr',
      kind: 'pr' as const,
      value: 'https://github.com/example/taskboard/pull/1',
      repositoryId: 1,
      pullRequestId: 1,
      headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
  ],
  createdAt: '2026-01-02T00:00:00.000Z',
} satisfies NonNullable<WorkIssueViewResponse['delivery']>;

function evidenceHtml(orderState: string, heading: string): string {
  const collapsed = collapseAcceptedEvidence(orderState);
  return renderToStaticMarkup(
    createElement(
      'div',
      null,
      createElement(DeliveryEvidence, {
        delivery,
        heading,
        collapsed,
        orderKind: 'implement',
      }),
      createElement(IndependentReviewSection, {
        collapsed,
        verdict: 'pass',
        children: createElement('p', null, 'Independent review passed on the delivered revision.'),
      }),
    ),
  );
}

describe('Timeline', () => {
  it('shows every entry when there are 15', () => {
    const items = Array.from({ length: 15 }, (_, index) => comment(index + 1));
    const html = timelineHtml(items);
    expect(html).not.toContain('earlier');
    expect(html).toContain('id="comment-1"');
    expect(html).toContain('id="comment-15"');
    expect(html.match(/<li /g)).toHaveLength(15);
  });

  it('hides earlier entries behind a button when there are 16, keeping oldest-first order', () => {
    const items = [
      activity(1),
      ...Array.from({ length: 15 }, (_, index) => comment(index + 1)),
    ];
    const html = timelineHtml(items);
    expect(html).toContain('Show 6 earlier entries');
    expect(html).not.toContain('Issue created');
    expect(html).not.toContain('id="comment-1"');
    expect(html).not.toContain('Comment 5');
    expect(html).toContain('id="comment-6"');
    expect(html).toContain('id="comment-15"');
    expect(html.indexOf('id="comment-6"')).toBeLessThan(html.indexOf('id="comment-15"'));
    expect(html.indexOf('Show 6 earlier entries')).toBeLessThan(html.indexOf('id="comment-6"'));
    expect(html.match(/<li /g)).toHaveLength(10);
  });

  it('reveals a linked comment that sits among the hidden earlier entries', () => {
    const items = Array.from({ length: 16 }, (_, index) => comment(index + 1));
    const html = timelineHtml(items, '#comment-2');
    expect(html).not.toContain('Show 6 earlier entries');
    expect(html).toContain('id="comment-2"');
    expect(html).toContain('Comment 2');
    expect(html).toContain('id="comment-16"');
    expect(html.match(/<li /g)).toHaveLength(16);
  });

  it('renders an auto-queue release as a planning-container message, not a status change', () => {
    const html = timelineHtml([
      statusChanged(1, { from: 'backlog', to: 'backlog', autoQueueReleased: true, workOrderId: 4 }),
    ]);
    expect(html).toContain('Queued work released: issue became a planning container');
    expect(html).not.toContain('Status changed from');
    expect(html).not.toContain('Status changed to');
  });

  it('renders an auto-queue release the same way when the parent is not in backlog', () => {
    const html = timelineHtml([
      statusChanged(1, { from: 'todo', to: 'todo', autoQueueReleased: true }),
    ]);
    expect(html).toContain('Queued work released: issue became a planning container');
    expect(html).not.toContain('Status changed from');
    expect(html).not.toContain('To do');
  });

  it('renders an ordinary status change as before', () => {
    const html = timelineHtml([
      statusChanged(1, { from: 'backlog', to: 'in_progress' }, 'agent'),
    ]);
    expect(html).toContain('Status changed from Backlog to In progress');
    expect(html).not.toContain('Queued work released');
  });

  it('keeps the sub-issues-completed, stale-claim and marked-as-shipped suffixes', () => {
    const completed = timelineHtml([
      statusChanged(1, { from: 'backlog', to: 'done', reason: 'sub_issues_completed' }),
    ]);
    expect(completed).toContain('Status changed from Backlog to Done (all sub-issues completed)');

    const reclaimed = timelineHtml([
      statusChanged(2, { from: 'in_progress', to: 'todo', reclaimed: true }, 'agent'),
    ]);
    expect(reclaimed).toContain('Status changed from In progress to To do (stale claim reclaimed)');

    const shipped = timelineHtml([
      statusChanged(
        3,
        {
          from: 'review',
          to: 'done',
          markedShipped: true,
          pullRequests: ['https://github.com/example/taskboard/pull/1'],
        },
        'user',
      ),
    ]);
    expect(shipped).toContain(
      'Status changed from Review to Done. Marked as shipped by the owner (https://github.com/example/taskboard/pull/1)',
    );
  });

  it('still renders a same-status lifecycle fact as a status change', () => {
    const html = timelineHtml([
      statusChanged(1, { from: 'blocked', to: 'blocked', managedStop: true }, 'user'),
    ]);
    expect(html).toContain('Status changed from Blocked to Blocked');
    expect(html).not.toContain('Queued work released');
  });
});

describe('accepted delivery evidence', () => {
  it('keeps a submitted delivery, its checks, and the review open', () => {
    const html = evidenceHtml('submitted', 'Delivery under review');
    expect(html).toContain('<h3>Delivery under review</h3>');
    expect(html).toContain('Shipped the shorter issue page.');
    expect(html).toContain('c1: pass');
    expect(html).toContain('https://github.com/example/taskboard/pull/1');
    expect(html).toContain('<h3>Independent review</h3>');
    expect(html).toContain('Independent review passed on the delivered revision.');
    expect(html).not.toContain('<details');
  });

  it('folds an accepted delivery into three closed disclosures', () => {
    const html = evidenceHtml('accepted', 'Delivery');
    expect(html.match(/<details(?![^>]*\sopen)/g)).toHaveLength(3);
    expect(html).toContain('<summary><h3>Delivery</h3></summary>');
    expect(html).toContain('2 check results');
    expect(html).toContain('verdict pass');
    const deliveryBlock = html.slice(
      html.indexOf('<summary><h3>Delivery</h3></summary>'),
      html.indexOf('<summary><h3>Checks</h3>'),
    );
    expect(deliveryBlock).toContain('Shipped the shorter issue page.');
    expect(deliveryBlock).toContain('https://github.com/example/taskboard/pull/1');
    expect(deliveryBlock).not.toContain('c1: pass');
    expect(html).toContain('c1: pass');
    expect(html).toContain('Independent review passed on the delivered revision.');
  });

  it('leaves delivery and review open when work was marked shipped without acceptance', () => {
    expect(collapseAcceptedEvidence('cancelled')).toBe(false);
    expect(collapseAcceptedEvidence('superseded')).toBe(false);
    expect(collapseAcceptedEvidence(null)).toBe(false);
    const html = evidenceHtml('cancelled', 'Delivery');
    expect(html).toContain('<h3>Delivery</h3>');
    expect(html).toContain('c1: pass');
    expect(html).toContain('<h3>Independent review</h3>');
    expect(html).not.toContain('<details');
  });
});
