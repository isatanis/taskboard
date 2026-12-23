import { describe, expect, it } from 'vitest';
import type { WorkProposalContent } from '../../src/shared/contracts.js';
import {
  proposalContentFromDraft,
  proposalDraftFromContent,
} from '../../src/web/lib/proposalDraft.js';

function content(over: Partial<WorkProposalContent> = {}): WorkProposalContent {
  return {
    objective: 'Keep list fields editable',
    nonGoals: ['Do not rewrite the preview'],
    repositorySuggestions: [1],
    candidateDuplicateKeys: ['TB-51'],
    criteria: ['Typed spaces stay in the box'],
    unresolvedDecisions: ['Keep the current save notice?'],
    testPlan: 'Type a second item, then save.',
    children: [
      {
        localId: 'edit-form',
        title: 'Keep raw draft text',
        descriptionMd: 'Parse lists on save.',
        acceptanceCriteriaMd: '- raw text stays until save',
        repositoryIds: [1],
        criteria: ['Child criteria stay editable'],
        dependsOnLocalIds: [],
      },
      {
        localId: 'save-parse',
        title: 'Parse on save',
        descriptionMd: 'Send cleaned lists.',
        repositoryIds: [1, 2],
        criteria: ['Save stores trimmed lists'],
        dependsOnLocalIds: ['edit-form'],
      },
    ],
    ...over,
  };
}

describe('proposalDraftFromContent', () => {
  it('joins stored lists the way the edit form shows them', () => {
    const draft = proposalDraftFromContent(content());
    expect(draft.criteria).toBe('Typed spaces stay in the box');
    expect(draft.nonGoals).toBe('Do not rewrite the preview');
    expect(draft.unresolvedDecisions).toBe('Keep the current save notice?');
    expect(draft.candidateDuplicateKeys).toBe('TB-51');
    expect(draft.repositorySuggestions).toBe('1');
    expect(draft.children[1]?.criteria).toBe('Save stores trimmed lists');
    expect(draft.children[1]?.repositoryIds).toBe('1, 2');
    expect(draft.children[1]?.dependsOnLocalIds).toBe('edit-form');
  });
});

describe('proposalContentFromDraft', () => {
  it('round-trips already cleaned proposal content', () => {
    const original = content();
    expect(proposalContentFromDraft(proposalDraftFromContent(original))).toEqual(original);
  });

  it('keeps raw one-per-line text on the draft and cleans it only when converting', () => {
    const draft = proposalDraftFromContent(content());
    draft.criteria = 'First item \n\n- second item\n* third item\n  ';
    draft.nonGoals = 'Skip docs\n';
    draft.unresolvedDecisions = '\nNeed a decision \n\n';
    draft.children[0]!.criteria = 'Child one\n\n- child two ';

    expect(draft.criteria).toBe('First item \n\n- second item\n* third item\n  ');
    expect(proposalContentFromDraft(draft)).toMatchObject({
      criteria: ['First item', 'second item', 'third item'],
      nonGoals: ['Skip docs'],
      unresolvedDecisions: ['Need a decision'],
      children: [
        { localId: 'edit-form', criteria: ['Child one', 'child two'] },
        { localId: 'save-parse', criteria: ['Save stores trimmed lists'] },
      ],
    });
  });

  it('keeps raw comma text on the draft and cleans it only when converting', () => {
    const draft = proposalDraftFromContent(content());
    draft.candidateDuplicateKeys = 'TB-51, TB-57, ';
    draft.repositorySuggestions = '1, abc, 0, -2, 2, ';
    draft.children[0]!.repositoryIds = '1, nope, 3';
    draft.children[1]!.dependsOnLocalIds = 'edit-form, ';

    expect(draft.candidateDuplicateKeys).toBe('TB-51, TB-57, ');
    expect(draft.repositorySuggestions).toBe('1, abc, 0, -2, 2, ');
    expect(proposalContentFromDraft(draft)).toMatchObject({
      candidateDuplicateKeys: ['TB-51', 'TB-57'],
      repositorySuggestions: [1, 2],
      children: [
        { localId: 'edit-form', repositoryIds: [1, 3] },
        { localId: 'save-parse', dependsOnLocalIds: ['edit-form'] },
      ],
    });
  });
});
