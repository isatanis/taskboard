export function extractIssueKeys(text: string, prefixes: string[]): string[] {
  const found: string[] = [];
  for (const prefix of prefixes) {
    const re = new RegExp(`\\b${prefix}-\\d+\\b`, 'gi');
    for (const m of text.matchAll(re)) {
      const key = m[0].toUpperCase();
      if (!found.includes(key)) found.push(key);
    }
  }
  return found;
}

export function parseIssueKeyFromBranch(branch: string, prefixes: string[]): string | null {
  const m = branch.match(/^([A-Za-z]{2,5}-\d+)(?:-|$)/);
  if (!m) return null;
  const key = m[1].toUpperCase();
  const prefix = key.split('-')[0];
  return prefixes.includes(prefix) ? key : null;
}

/**
 * GitHub-style closing references: a closing keyword immediately followed by
 * one or more issue keys (a comma/`and` separated list after a single keyword
 * closes every key in the list, mirroring GitHub). Case-insensitive; only
 * keys whose prefix is in `prefixes` are returned.
 */
const CLOSING_KEYWORDS =
  '(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)';
const CLOSING_LIST =
  '[A-Za-z]{2,5}-\\d+\\b(?:[\\s,]+(?:and\\s+)?[A-Za-z]{2,5}-\\d+\\b)*';

export function extractClosingIssueKeys(text: string, prefixes: string[]): string[] {
  const found: string[] = [];
  const re = new RegExp(
    `\\b${CLOSING_KEYWORDS}\\b[\\s:]+(${CLOSING_LIST})`,
    'gi',
  );
  for (const m of text.matchAll(re)) {
    for (const key of extractIssueKeys(m[1], prefixes)) {
      if (!found.includes(key)) found.push(key);
    }
  }
  return found;
}

export interface PrIssueKeyClassification {
  /** Every issue key the PR links to (visibility), branch key first. */
  linkedKeys: string[];
  /**
   * Keys eligible for the `onPrMerged` status transition on merge: the
   * branch key and explicit closing references in the title/body. Plain
   * title/body mentions link without transitioning — naming a follow-up
   * key in a PR body must not move that issue when the PR merges (TB-10).
   */
  transitionKeys: string[];
}

export function classifyPrIssueKeys(
  input: {
    branch?: string | null;
    title?: string | null;
    body?: string | null;
  },
  prefixes: string[],
): PrIssueKeyClassification {
  const branchKey = input.branch
    ? parseIssueKeyFromBranch(input.branch, prefixes)
    : null;
  const titleAndBody = `${input.title ?? ''}\n${input.body ?? ''}`;
  const mentioned = extractIssueKeys(titleAndBody, prefixes);
  const closing = extractClosingIssueKeys(titleAndBody, prefixes);

  const linkedKeys: string[] = [];
  for (const key of [branchKey, ...mentioned]) {
    if (key !== null && !linkedKeys.includes(key)) linkedKeys.push(key);
  }

  const transitionKeys: string[] = [];
  for (const key of [branchKey, ...closing]) {
    if (key !== null && !transitionKeys.includes(key)) transitionKeys.push(key);
  }

  return { linkedKeys, transitionKeys };
}

export function slugifyBranchTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
}

export function branchNameForIssue(key: string, title: string): string {
  const slug = slugifyBranchTitle(title);
  return slug ? `${key.toUpperCase()}-${slug}` : key.toUpperCase();
}
