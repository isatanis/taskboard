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
 * one or more issue keys. A list after a single keyword closes every key in
 * the list, but only across explicit separators — a comma or the word
 * `and`, optionally surrounded by horizontal whitespace. Bare whitespace
 * alone does not extend the list, so `Fixes IS-7 IS-8` closes only IS-7
 * (IS-8 is a plain mention). Title and body are classified separately and
 * each line independently (see below), so a closing list can never span a
 * source boundary (title → body) or a line boundary (LF/CR/CRLF, including
 * blank lines). Case-insensitive; only keys whose prefix is in `prefixes`
 * are returned.
 */
const CLOSING_KEYWORDS =
  '(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)';
const ISSUE_KEY_PATTERN = '[A-Za-z]{2,5}-\\d+\\b';
const LIST_SEPARATOR =
  '(?:[ \\t]*,[ \\t]*(?:and[ \\t]+)?|[ \\t]+and[ \\t]+)';
const CLOSING_LIST = `${ISSUE_KEY_PATTERN}(?:${LIST_SEPARATOR}${ISSUE_KEY_PATTERN})*`;

export function extractClosingIssueKeys(text: string, prefixes: string[]): string[] {
  const found: string[] = [];
  // Per-line matching is the boundary: `\r\n`, `\n`, and `\r` all end a
  // line, so no separator (comma, `and`, or whitespace) can carry a
  // closing list across lines. The keyword separator itself also accepts
  // only horizontal whitespace (and an optional colon), never a newline.
  const re = new RegExp(
    `\\b${CLOSING_KEYWORDS}\\b(?:[ \\t]*:[ \\t]*|[ \\t]+)(${CLOSING_LIST})`,
    'gi',
  );
  for (const line of text.split(/\r\n|\r|\n/)) {
    for (const m of line.matchAll(re)) {
      for (const key of extractIssueKeys(m[1], prefixes)) {
        if (!found.includes(key)) found.push(key);
      }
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
  // Title and body are parsed separately, never concatenated for closing
  // classification: concatenating them let a title closing list run
  // straight into the body's first line (`Fixes EX-7` + `EX-8 is tracked
  // separately.` closed both). Plain mentions still link from both
  // sources, title first, with the branch key ahead of all of them.
  const mentioned: string[] = [];
  for (const key of [
    ...extractIssueKeys(input.title ?? '', prefixes),
    ...extractIssueKeys(input.body ?? '', prefixes),
  ]) {
    if (!mentioned.includes(key)) mentioned.push(key);
  }
  const closing: string[] = [];
  for (const key of [
    ...extractClosingIssueKeys(input.title ?? '', prefixes),
    ...extractClosingIssueKeys(input.body ?? '', prefixes),
  ]) {
    if (!closing.includes(key)) closing.push(key);
  }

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
