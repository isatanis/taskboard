import type { WorkProposalChild, WorkProposalContent } from '../../shared/contracts.js';
import { joinCommaList, parseCommaList } from './factorySettings.js';

export type ProposalChildEditDraft = Omit<
  WorkProposalChild,
  'repositoryIds' | 'criteria' | 'dependsOnLocalIds'
> & {
  repositoryIds: string;
  criteria: string;
  dependsOnLocalIds: string;
};

export type ProposalEditDraft = Omit<
  WorkProposalContent,
  | 'nonGoals'
  | 'repositorySuggestions'
  | 'candidateDuplicateKeys'
  | 'criteria'
  | 'unresolvedDecisions'
  | 'children'
> & {
  nonGoals: string;
  repositorySuggestions: string;
  candidateDuplicateKeys: string;
  criteria: string;
  unresolvedDecisions: string;
  children: ProposalChildEditDraft[];
};

function linesToList(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter((line) => line !== '');
}

function csvToIds(text: string): number[] {
  return text
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function joinIds(ids: readonly number[]): string {
  return ids.join(', ');
}

export function proposalDraftFromContent(content: WorkProposalContent): ProposalEditDraft {
  return {
    ...content,
    nonGoals: content.nonGoals.join('\n'),
    repositorySuggestions: joinIds(content.repositorySuggestions),
    candidateDuplicateKeys: joinCommaList(content.candidateDuplicateKeys),
    criteria: content.criteria.join('\n'),
    unresolvedDecisions: content.unresolvedDecisions.join('\n'),
    children: content.children.map((child) => ({
      ...child,
      repositoryIds: joinIds(child.repositoryIds),
      criteria: child.criteria.join('\n'),
      dependsOnLocalIds: joinCommaList(child.dependsOnLocalIds),
    })),
  };
}

export function proposalContentFromDraft(draft: ProposalEditDraft): WorkProposalContent {
  return {
    ...draft,
    nonGoals: linesToList(draft.nonGoals),
    repositorySuggestions: csvToIds(draft.repositorySuggestions),
    candidateDuplicateKeys: parseCommaList(draft.candidateDuplicateKeys),
    criteria: linesToList(draft.criteria),
    unresolvedDecisions: linesToList(draft.unresolvedDecisions),
    children: draft.children.map((child) => ({
      ...child,
      repositoryIds: csvToIds(child.repositoryIds),
      criteria: linesToList(child.criteria),
      dependsOnLocalIds: parseCommaList(child.dependsOnLocalIds),
    })),
  };
}
