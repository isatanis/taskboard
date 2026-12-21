import { describe, expect, it } from 'vitest';
import { deriveWorkBranch, kindUsesWorkBranch } from '../../src/server/lib/workBranch.js';
import { parseIssueKeyFromBranch } from '../../src/server/lib/prLink.js';

describe('deriveWorkBranch', () => {
  it('builds <KEY>-<slug> from the lowercased title', () => {
    expect(deriveWorkBranch('IS-12', 'Fix the Login Redirect!')).toBe('IS-12-fix-the-login-redirect');
  });

  it('reduces to [a-z0-9-], collapses dashes and trims the edges', () => {
    expect(deriveWorkBranch('IS-12', '  --Add   café_support (v2) / API?? ')).toBe('IS-12-add-cafe-support-v2-api');
    expect(deriveWorkBranch('IS-12', 'a---b')).toBe('IS-12-a-b');
  });

  it('caps the whole branch at 60 characters without a trailing dash', () => {
    const branch = deriveWorkBranch('IS-12', 'word '.repeat(40));
    expect(branch.length).toBeLessThanOrEqual(60);
    expect(branch.endsWith('-')).toBe(false);
    expect(branch.startsWith('IS-12-word-word')).toBe(true);
    // A cut that lands on a dash drops it.
    const cut = deriveWorkBranch('IS-12', `${'a'.repeat(53)} tail`);
    expect(cut).toBe(`IS-12-${'a'.repeat(53)}`);
    expect(cut.length).toBe(59);
  });

  it('folds diacritics and the dotless i into ASCII', () => {
    expect(deriveWorkBranch('TB-3', 'Şifre değiştirme ışığı')).toBe('TB-3-sifre-degistirme-isigi');
  });

  it('falls back to <KEY>-work when the title has no usable characters', () => {
    expect(deriveWorkBranch('IS-12', '日本語 !!!')).toBe('IS-12-work');
    expect(deriveWorkBranch('IS-12', '')).toBe('IS-12-work');
  });

  it('keeps the key linkable through the PR branch parser', () => {
    expect(parseIssueKeyFromBranch(deriveWorkBranch('TB-14', 'Markdown editor'), ['TB'])).toBe('TB-14');
  });
});

describe('kindUsesWorkBranch', () => {
  it('excludes only the read-only kinds', () => {
    expect(kindUsesWorkBranch('implement')).toBe(true);
    expect(kindUsesWorkBranch('research')).toBe(true);
    expect(kindUsesWorkBranch('review')).toBe(false);
    expect(kindUsesWorkBranch('refine')).toBe(false);
  });
});
