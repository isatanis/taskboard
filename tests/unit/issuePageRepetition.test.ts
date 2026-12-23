import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { buildOutcomeInstructions } from '../../runner/src/outcome.js';
import {
  buildRefineInteractiveWorkInstructions,
  buildRefineRunnerWorkInstructions,
} from '../../src/server/lib/instructions.js';
import { applyRefineBlock } from '../../src/server/lib/refineMerge.js';
import {
  workProposalContentSchema,
  type WorkOrderSnapshot,
  type WorkProposalResponse,
} from '../../src/shared/contracts.js';
import ApprovedPlan from '../../src/web/components/ApprovedPlan.js';
import Markdown from '../../src/web/components/Markdown.js';
import { DecidedProposal } from '../../src/web/components/ProposalContent.js';

const content = workProposalContentSchema.parse({
  objective: 'Sort the export by date',
  nonGoals: ['Other columns'],
  testPlan: 'Export two rows and compare their order',
});

function markdown(source: string): string {
  return renderToStaticMarkup(createElement(Markdown, null, source));
}

describe('Markdown comment handling', () => {
  it('hides the refine markers and keeps the text between them', () => {
    const html = markdown(applyRefineBlock('Owner text.', content));
    expect(html).not.toContain('refine');
    expect(html).toContain('Owner text.');
    expect(html).toContain('Sort the export by date');
    expect(html).toContain('Other columns');
    expect(html).toContain('compare their order');
  });

  it('keeps comments inside code and never renders raw HTML', () => {
    const html = markdown(
      'Use `<!-- a -->` here.\n\n```\n<!-- b -->\n```\n\n<script>alert(1)</script>\n\nx <!-- c --> y',
    );
    expect(html).toContain('&lt;!-- a --&gt;');
    expect(html).toContain('&lt;!-- b --&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('!-- c');
  });
});

describe('ApprovedPlan', () => {
  const snapshot = {
    objective: 'Sort the export',
    description: 'Long owner description',
    criteria: [{ id: 'c1', text: '- [ ] Every test in `x` passes' }],
  } as unknown as WorkOrderSnapshot;

  it('is collapsed and renders criteria without a second bullet', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovedPlan, { snapshot, currentDescription: 'Long owner description' }),
    );
    expect(html).toMatch(/^<details(?![^>]*\sopen)/);
    expect(html).toContain('<summary><h3>Approved plan</h3></summary>');
    expect(html).toContain('<code>c1</code>');
    expect(html).toContain('<p>Every test in <code>x</code> passes</p>');
    expect(html).not.toContain('Long owner description');
  });

  it('shows the approved description once it differs from the issue', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovedPlan, { snapshot, currentDescription: 'Edited since' }),
    );
    expect(html).toContain('Long owner description');
  });
});

describe('DecidedProposal', () => {
  it('is one collapsed line naming the state, with each part once', () => {
    const proposal: WorkProposalResponse = {
      id: 3,
      deliveryId: 1,
      orderId: 1,
      issueId: 1,
      sourceKey: 'IS-1',
      state: 'applied',
      revision: 1,
      sourceScopeVersion: 1,
      content,
      childIds: [],
      childKeys: [],
      appliedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(DecidedProposal, { proposal })),
    );
    expect(html).toMatch(/^<details(?![^>]*\sopen)[^>]*><summary>Proposal #3 <strong>applied<\/strong><\/summary>/);
    for (const text of ['Sort the export by date', 'Other columns', 'compare their order']) {
      expect(html.split(text)).toHaveLength(2);
    }
    expect(html).not.toContain('Original issue');
  });
});

describe('refine instructions', () => {
  it('ask every refine client for a concise proposal', () => {
    for (const text of [
      buildRefineInteractiveWorkInstructions('IS-1'),
      buildRefineRunnerWorkInstructions('IS-1'),
      buildOutcomeInstructions({ runId: 1, resultPath: '/x' }),
    ]) {
      expect(text).toContain('never restate the description');
      expect(text).toContain('carry over what still applies');
      expect(text).toContain('not standard project steps');
    }
  });
});
