import { describe, expect, it } from 'vitest';
import { applyRefineBlock, mergeAcceptanceCriteria } from '../../src/server/lib/refineMerge.js';
import type { WorkProposalContent } from '../../src/shared/contracts.js';

function content(over: Partial<WorkProposalContent> = {}): WorkProposalContent {
  return {
    objective: 'Export issues as CSV',
    nonGoals: [],
    repositorySuggestions: [],
    candidateDuplicateKeys: [],
    criteria: [],
    unresolvedDecisions: [],
    testPlan: '',
    children: [],
    ...over,
  };
}

describe('mergeAcceptanceCriteria', () => {
  it('keeps owner text verbatim and appends missing criteria with the agent prefix', () => {
    const owner = '- Export button works\n* Handles empty boards  ';
    const merged = mergeAcceptanceCriteria(owner, ['CSV has a header row']);
    expect(merged).toBe(`${owner.trimEnd()}\n- (agent) CSV has a header row`);
    expect(merged!.startsWith(owner.trimEnd())).toBe(true);
  });

  it('de-duplicates case-insensitively against owner lines, bullets and earlier agent lines', () => {
    const merged = mergeAcceptanceCriteria('- [ ] Export Button Works\n- (agent) Header row', [
      'export button works',
      'HEADER ROW',
      'Escapes commas',
      'escapes commas',
    ]);
    expect(merged).toBe('- [ ] Export Button Works\n- (agent) Header row\n- (agent) Escapes commas');
  });

  it('returns the existing value untouched when nothing is new', () => {
    expect(mergeAcceptanceCriteria('- a', ['A'])).toBe('- a');
    expect(mergeAcceptanceCriteria(null, [])).toBeNull();
  });

  it('starts a fresh list when the owner wrote none', () => {
    expect(mergeAcceptanceCriteria(null, ['One', '(agent) Two'])).toBe(
      '- (agent) One\n- (agent) Two',
    );
    expect(mergeAcceptanceCriteria('  \n', ['One'])).toBe('- (agent) One');
  });
});

describe('applyRefineBlock', () => {
  it('appends a fenced block after the owner description', () => {
    const out = applyRefineBlock(
      'Owner wrote this.',
      content({ nonGoals: ['No xlsx'], testPlan: 'Export a board and diff the CSV.' }),
    );
    expect(out).toBe(
      [
        'Owner wrote this.',
        '',
        '<!-- refine -->',
        '**Scope:** Export issues as CSV',
        '',
        '**Out of scope:**',
        '- No xlsx',
        '',
        '**Test plan:** Export a board and diff the CSV.',
        '<!-- /refine -->',
      ].join('\n'),
    );
  });

  it('replaces a previous block instead of stacking another', () => {
    const first = applyRefineBlock('Owner text', content({ objective: 'First scope' }));
    const second = applyRefineBlock(first, content({ objective: 'Second scope $& done' }));
    expect(second.match(/<!-- refine -->/g)).toHaveLength(1);
    expect(second).toContain('**Scope:** Second scope $& done');
    expect(second).not.toContain('First scope');
    expect(second.startsWith('Owner text\n\n')).toBe(true);
  });

  it('is just the block for an empty description', () => {
    expect(applyRefineBlock('', content()).startsWith('<!-- refine -->')).toBe(true);
  });
});
