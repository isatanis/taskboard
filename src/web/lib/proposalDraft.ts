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

function keepListIfUnchanged<T>(
  currentText: string,
  loadedText: string,
  original: readonly T[],
  parse: (text: string) => T[],
): T[] {
  return currentText === loadedText ? [...original] : parse(currentText);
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

export function proposalContentFromDraft(
  draft: ProposalEditDraft,
  original: WorkProposalContent,
): WorkProposalContent {
  const loaded = proposalDraftFromContent(original);
  return {
    ...draft,
    // Re-parsing a list the owner did not edit rewrites stored entries that
    // start with * or - or contain a new line.
    nonGoals: keepListIfUnchanged(draft.nonGoals, loaded.nonGoals, original.nonGoals, linesToList),
    repositorySuggestions: keepListIfUnchanged(
      draft.repositorySuggestions,
      loaded.repositorySuggestions,
      original.repositorySuggestions,
      csvToIds,
    ),
    candidateDuplicateKeys: keepListIfUnchanged(
      draft.candidateDuplicateKeys,
      loaded.candidateDuplicateKeys,
      original.candidateDuplicateKeys,
      parseCommaList,
    ),
    criteria: keepListIfUnchanged(draft.criteria, loaded.criteria, original.criteria, linesToList),
    unresolvedDecisions: keepListIfUnchanged(
      draft.unresolvedDecisions,
      loaded.unresolvedDecisions,
      original.unresolvedDecisions,
      linesToList,
    ),
    children: draft.children.map((child, index) => {
      const originalChild = original.children[index];
      const loadedChild = loaded.children[index];
      const sameChild =
        originalChild !== undefined &&
        loadedChild !== undefined &&
        originalChild.localId === child.localId;
      return {
        ...child,
        repositoryIds: sameChild
          ? keepListIfUnchanged(
              child.repositoryIds,
              loadedChild.repositoryIds,
              originalChild.repositoryIds,
              csvToIds,
            )
          : csvToIds(child.repositoryIds),
        criteria: sameChild
          ? keepListIfUnchanged(
              child.criteria,
              loadedChild.criteria,
              originalChild.criteria,
              linesToList,
            )
          : linesToList(child.criteria),
        dependsOnLocalIds: sameChild
          ? keepListIfUnchanged(
              child.dependsOnLocalIds,
              loadedChild.dependsOnLocalIds,
              originalChild.dependsOnLocalIds,
              parseCommaList,
            )
          : parseCommaList(child.dependsOnLocalIds),
      };
    }),
  };
}
