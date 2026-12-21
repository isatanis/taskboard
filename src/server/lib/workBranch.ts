const WORK_BRANCH_MAX_LENGTH = 60;

/**
 * Stable per-issue branch name `<KEY>-<slug-of-title>`. The key prefix keeps
 * PR linking working (`parseIssueKeyFromBranch`); the slug is lowercase
 * `[a-z0-9-]` so the result is always a safe git ref component.
 */
export function deriveWorkBranch(issueKey: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const branch = (slug === '' ? `${issueKey}-work` : `${issueKey}-${slug}`)
    .slice(0, WORK_BRANCH_MAX_LENGTH)
    .replace(/-+$/, '');
  return branch;
}

/** Review and refine orders are read-only and never get a work branch. */
export function kindUsesWorkBranch(kind: string): boolean {
  return kind !== 'review' && kind !== 'refine';
}
