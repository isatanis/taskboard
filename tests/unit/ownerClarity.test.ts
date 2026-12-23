import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  releaseReasonSchema,
  type IssueListItemResponse,
  type WorkOverviewItem,
} from '../../src/shared/contracts.js';
import WorkOverviewItemRow from '../../src/web/components/WorkOverviewItem.js';
import {
  acceptBlockedNote,
  holdSentence,
  reviewVerdictNote,
} from '../../src/web/lib/workLabels.js';
import { groupedIssues } from '../../src/web/pages/IssuesPage.js';

function row(patch: Partial<WorkOverviewItem>): string {
  const item = {
    section: 'needsAttention',
    attentionKind: 'held',
    issueId: 1,
    issueKey: 'TB-1',
    title: 'Title',
    status: 'blocked',
    summary: 'On hold (invalid_result)',
    blocker: 'invalid_result',
    question: null,
    run: null,
    order: { id: 1, kind: 'implement', state: 'held', scopeVersion: 1 },
    criteria: [],
    delivery: null,
    dependencies: [],
    duplicateOf: null,
    ...patch,
  } as unknown as WorkOverviewItem;
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(WorkOverviewItemRow, { item })),
  );
}

describe('hold and acceptance wording', () => {
  it('has a sentence for every release reason and shows unknown codes as is', () => {
    for (const reason of releaseReasonSchema.options) {
      expect(holdSentence(reason)).not.toMatch(/^On hold/);
    }
    expect(holdSentence('factory_cycle_cap')).toContain('Revise with feedback');
    expect(holdSentence('something_new')).toBe('On hold: something_new');
  });

  it('sends the owner to the proposal instead of blaming the evidence', () => {
    const note = acceptBlockedNote({
      kind: 'refine',
      acceptBlockedReasons: ['refinement_proposal'],
      canRevise: false,
    });
    expect(note).toContain('Apply or reject');
    expect(note).not.toContain('refinement_proposal');
  });

  it('does not suggest a retry that would hold an oversized plan again', () => {
    expect(holdSentence('context_budget_exceeded')).toContain('Supersede');
    expect(holdSentence('context_budget_exceeded')).toContain('Queue for an agent');
    expect(holdSentence('context_budget_exceeded')).not.toContain('retry');
    expect(holdSentence('context_budget_exceeded')).not.toContain('pause and resume');
  });

  it('names a non-pass verdict and only the actions offered', () => {
    const note = reviewVerdictNote('inconclusive', new Set(['revise', 'cancel']));
    expect(note).toContain('inconclusive');
    expect(note).toContain('Revise with feedback, or cancel the work');
    expect(note).not.toContain('Cancel review request');
    expect(reviewVerdictNote('inconclusive', new Set(['cancel_review']))).toContain(
      'Cancel review request',
    );
    expect(reviewVerdictNote('changes_requested', new Set(['cancel']))).not.toContain('Revise');
  });
});

describe('Work card', () => {
  it('shows a held order as a sentence without the code', () => {
    const html = row({});
    expect(html).toContain('without a result Taskboard could accept');
    expect(html).not.toContain('invalid_result');
  });

  it('calls a refinement a proposal and drops the lease of a finished run', () => {
    const html = row({
      attentionKind: 'owner_review',
      order: { id: 1, kind: 'refine', state: 'submitted', scopeVersion: 1 },
      run: { id: 1, attempt: 1, actor: 'a', state: 'succeeded' },
    } as Partial<WorkOverviewItem>);
    expect(html).toContain('Proposal awaiting your decision');
    expect(html).toContain('Review proposal');
    expect(html).not.toContain('active until');
  });

  it('collapses criteria behind a count and renders their Markdown', () => {
    const html = row({
      criteria: [
        { id: 'c1', text: '- [ ] Tests in `x` pass', result: null },
        { id: 'c2', text: 'Docs', result: 'pass' },
      ],
    } as Partial<WorkOverviewItem>);
    expect(html).toContain('<summary>1 of 2 criteria have evidence</summary>');
    expect(html).toContain('<code>x</code>');
    expect(html).not.toContain('[ ]');
  });
});

describe('issue list order', () => {
  it('puts newest top-level issues first and keeps subs in plan order', () => {
    const issue = (id: number, parentId: number | null = null) =>
      ({ id, parentId }) as IssueListItemResponse;
    const ordered = groupedIssues([issue(1), issue(2, 1), issue(3, 1), issue(4)]);
    expect(ordered.map((i) => i.id)).toEqual([4, 1, 2, 3]);
  });
});
