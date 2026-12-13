import { describe, it, expect } from 'vitest';
import {
  extractIssueKeys,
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
