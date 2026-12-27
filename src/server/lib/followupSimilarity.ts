/**
 * Deterministic follow-up duplicate check. Titles match after a simple
 * normalization; descriptions use token Jaccard after dropping shared
 * report headings so two different defects that both say
 * repro/expected/actual do not collapse. When either description is
 * empty, only an equal normalized title matches. Uncertain pairs stay
 * unmatched so a missed duplicate is preferred over a lost defect.
 */

const DESCRIPTION_STOPWORDS = new Set([
  'repro',
  'reproduce',
  'reproduction',
  'steps',
  'step',
  'expected',
  'actual',
  'observed',
  'behaviour',
  'behavior',
  'result',
  'results',
]);

/** Token overlap required before two non-empty descriptions count as the same defect. */
export const FOLLOWUP_DESCRIPTION_SIMILARITY = 0.7;

export function normalizeFollowupTitle(title: string): string {
  return title
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function followupDescriptionTokens(description: string): string[] {
  return description
    .normalize('NFKC')
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1 && !DESCRIPTION_STOPWORDS.has(token));
}

export function followupDescriptionSimilarity(a: string, b: string): number {
  const left = new Set(followupDescriptionTokens(a));
  const right = new Set(followupDescriptionTokens(b));
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

export function followupsLikelyDuplicate(
  left: { title: string; descriptionMd: string },
  right: { title: string; descriptionMd: string },
): boolean {
  if (normalizeFollowupTitle(left.title) !== normalizeFollowupTitle(right.title)) {
    return false;
  }
  if (left.descriptionMd.trim() === '' || right.descriptionMd.trim() === '') {
    return true;
  }
  return followupDescriptionSimilarity(left.descriptionMd, right.descriptionMd) >= FOLLOWUP_DESCRIPTION_SIMILARITY;
}

/**
 * Same-run skip: compare against what this run already stored, not the
 * matched issue. An empty captured description matches any same-title
 * report as a project duplicate, but a later report with details still
 * has to be kept.
 */
export function sameRunFollowupAlreadyCaptured(
  incoming: { title: string; descriptionMd: string },
  captured: { title: string; descriptionMd: string },
): boolean {
  if (!followupsLikelyDuplicate(incoming, captured)) return false;
  if (captured.descriptionMd.trim() === '' && incoming.descriptionMd.trim() !== '') {
    return false;
  }
  return true;
}
