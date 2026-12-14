import { describe, it, expect } from 'vitest';
import {
  classifyPrIssueKeys,
  extractClosingIssueKeys,
  extractIssueKeys,
  extractClosingIssueKeys,
  classifyPrIssueKeys,
  parseIssueKeyFromBranch,
  slugifyBranchTitle,
  branchNameForIssue,
} from '../../src/server/lib/prLink.js';

describe('extractIssueKeys', () => {
  it('extracts keys case-insensitively and ignores non-matching prefixes', () => {
    expect(extractIssueKeys('fix is-15 and IS-2, not ISX-3', ['IS'])).toEqual(['IS-15', 'IS-2']);
  });

  it('deduplicates keys regardless of case, preserving first-seen order', () => {
    expect(extractIssueKeys('IS-15 then is-15 again, then IS-2', ['IS'])).toEqual([
      'IS-15',
      'IS-2',
    ]);
  });

  it('supports multiple prefixes', () => {
    expect(extractIssueKeys('fixes IS-1 and ZZ-9, not XX-3', ['IS', 'ZZ'])).toEqual([
      'IS-1',
      'ZZ-9',
    ]);
  });

  it('returns an empty array when nothing matches', () => {
    expect(extractIssueKeys('no issue keys here', ['IS'])).toEqual([]);
    expect(extractIssueKeys('IS-15', [])).toEqual([]);
  });
});

describe('extractClosingIssueKeys', () => {
  it('extracts keys after closing keywords, case-insensitively', () => {
    expect(extractClosingIssueKeys('Fixes IS-15 by tightening checks', ['IS'])).toEqual([
      'IS-15',
    ]);
    expect(extractClosingIssueKeys('closes is-2', ['IS'])).toEqual(['IS-2']);
    expect(extractClosingIssueKeys('Resolved: IS-3', ['IS'])).toEqual(['IS-3']);
  });

  it('treats a comma/and list after one keyword as closing every key in it', () => {
    expect(extractClosingIssueKeys('Fixes IS-1, IS-2 and IS-3.', ['IS'])).toEqual([
      'IS-1',
      'IS-2',
      'IS-3',
    ]);
  });

  it('ignores plain mentions and keys with unknown prefixes', () => {
    expect(extractClosingIssueKeys('Follow-ups filed in IS-16', ['IS'])).toEqual([]);
    expect(extractClosingIssueKeys('Fixes XX-9 and IS-1', ['IS'])).toEqual(['IS-1']);
    expect(extractClosingIssueKeys('Fixes IS-15', [])).toEqual([]);
  });

  it('deduplicates closing keys', () => {
    expect(extractClosingIssueKeys('Fixes IS-1. Closes IS-1 again.', ['IS'])).toEqual([
      'IS-1',
    ]);
  });
});

describe('classifyPrIssueKeys', () => {
  it('links body/title mentions but only transitions the branch key (TB-10)', () => {
    expect(
      classifyPrIssueKeys(
        {
          branch: 'IS-15-fix-auth',
          title: 'Fix auth (IS-15)',
          body: 'Fixes IS-15. Follow-ups filed in IS-16 and IS-17.',
        },
        ['IS'],
      ),
    ).toEqual({
      linkedKeys: ['IS-15', 'IS-16', 'IS-17'],
      transitionKeys: ['IS-15'],
    });
  });

  it('transitions a closing reference even without a branch key, while a plain title mention only links', () => {
    expect(
      classifyPrIssueKeys(
        {
          branch: 'fix-session-check',
          title: 'Fix the session check (IS-15)',
          body: 'Resolves IS-16.',
        },
        ['IS'],
      ),
    ).toEqual({
      linkedKeys: ['IS-15', 'IS-16'],
      transitionKeys: ['IS-16'],
    });
  });

  it('links title/body mentions when there is no branch or closing key', () => {
    expect(
      classifyPrIssueKeys(
        { branch: 'feature/foo', title: 'Work for IS-2', body: 'See also IS-3.' },
        ['IS'],
      ),
    ).toEqual({ linkedKeys: ['IS-2', 'IS-3'], transitionKeys: [] });
  });

  it('returns empty classification when nothing matches', () => {
    expect(
      classifyPrIssueKeys({ branch: null, title: null, body: null }, ['IS']),
    ).toEqual({ linkedKeys: [], transitionKeys: [] });
    expect(classifyPrIssueKeys({}, ['IS'])).toEqual({
      linkedKeys: [],
      transitionKeys: [],
    });
  });
});

describe('parseIssueKeyFromBranch', () => {
  it('parses the leading key from a branch name', () => {
    expect(parseIssueKeyFromBranch('IS-15-fix-auth', ['IS'])).toBe('IS-15');
  });

  it('parses a branch that is only the key', () => {
    expect(parseIssueKeyFromBranch('IS-15', ['IS'])).toBe('IS-15');
  });

  it('uppercases a lowercase key', () => {
    expect(parseIssueKeyFromBranch('is-15-fix-auth', ['IS'])).toBe('IS-15');
  });

  it('returns null for a branch without a leading key', () => {
    expect(parseIssueKeyFromBranch('feature/foo', ['IS'])).toBeNull();
  });

  it('returns null when the prefix is not in the allowed list', () => {
    expect(parseIssueKeyFromBranch('ZZ-9-x', ['IS'])).toBeNull();
  });

  it('returns null when digits are not followed by a dash or end of string', () => {
    expect(parseIssueKeyFromBranch('IS-15fix', ['IS'])).toBeNull();
  });
});

describe('extractClosingIssueKeys', () => {
  it('extracts keys after a closing keyword, including comma/and lists', () => {
    expect(extractClosingIssueKeys('Fixes IS-15 by tightening', ['IS'])).toEqual(['IS-15']);
    expect(extractClosingIssueKeys('closes IS-15, IS-16', ['IS'])).toEqual(['IS-15', 'IS-16']);
    expect(extractClosingIssueKeys('Resolved IS-15 and IS-16.', ['IS'])).toEqual(['IS-15', 'IS-16']);
  });

  it('ignores plain mentions without a closing keyword', () => {
    expect(extractClosingIssueKeys('Follow-up filed as IS-16. See IS-15', ['IS'])).toEqual([]);
  });
});

describe('classifyPrIssueKeys', () => {
  it('branch key transitions; a plain body mention links without transitioning (TB-12/TB-10)', () => {
    expect(
      classifyPrIssueKeys(
        { branch: 'IS-15-fix-auth', title: 'Fix the check', body: 'Follow-up filed as IS-16.' },
        ['IS'],
      ),
    ).toEqual({ linkedKeys: ['IS-15', 'IS-16'], transitionKeys: ['IS-15'] });
  });

  it('closing references transition even without a branch key', () => {
    expect(
      classifyPrIssueKeys(
        { branch: 'fix-session-check', title: 'Fix it (IS-16)', body: 'Fixes IS-15' },
        ['IS'],
      ),
    ).toEqual({ linkedKeys: ['IS-16', 'IS-15'], transitionKeys: ['IS-15'] });
  });
});

describe('slugifyBranchTitle', () => {
  it('lowercases and collapses non-alphanumeric runs to single dashes', () => {
    expect(slugifyBranchTitle('Fix Auth!')).toBe('fix-auth');
    expect(slugifyBranchTitle('  --Hello   World-- ')).toBe('hello-world');
  });

  it('returns empty string for an empty or punctuation-only title', () => {
    expect(slugifyBranchTitle('')).toBe('');
    expect(slugifyBranchTitle('!!!')).toBe('');
  });

  it('truncates to 40 characters and trims a trailing dash left by truncation', () => {
    expect(slugifyBranchTitle(`${'a'.repeat(39)} b`)).toBe('a'.repeat(39));
    expect(slugifyBranchTitle('a'.repeat(50))).toBe('a'.repeat(40));
  });
});

describe('branchNameForIssue', () => {
  it('joins the uppercased key and slugified title', () => {
    expect(branchNameForIssue('IS-15', 'Fix Auth!')).toBe('IS-15-fix-auth');
    expect(branchNameForIssue('is-15', 'Fix Auth')).toBe('IS-15-fix-auth');
  });

  it('returns just the key when the title slugifies to empty', () => {
    expect(branchNameForIssue('IS-15', '')).toBe('IS-15');
    expect(branchNameForIssue('IS-15', '!!!')).toBe('IS-15');
  });
});
