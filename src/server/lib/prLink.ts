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

export function slugifyBranchTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
}

export function branchNameForIssue(key: string, title: string): string {
  const slug = slugifyBranchTitle(title);
  return slug ? `${key.toUpperCase()}-${slug}` : key.toUpperCase();
}
