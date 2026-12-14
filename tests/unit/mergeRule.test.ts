import { describe, it, expect } from 'vitest';
import {
  parseGithubPullRequestUrl,
  targetStatusOnPrMerged,
} from '../../src/server/services/pullRequests.js';
import type { IssueStatus } from '../../src/shared/contracts.js';

describe('targetStatusOnPrMerged (pure merge rule)', () => {
  it("setting 'none' never moves any status", () => {
    for (const status of ['backlog', 'todo', 'in_progress', 'blocked', 'review', 'done', 'cancelled'] as IssueStatus[]) {
      expect(targetStatusOnPrMerged(status, 'none')).toBeNull();
    }
  });

  it("setting 'review' targets review except done/cancelled which are never touched", () => {
    expect(targetStatusOnPrMerged('backlog', 'review')).toBe('review');
    expect(targetStatusOnPrMerged('todo', 'review')).toBe('review');
    expect(targetStatusOnPrMerged('in_progress', 'review')).toBe('review');
    // blocked is not terminal: a merged PR still moves it (the pending
    // question comment stays visible in the timeline).
    expect(targetStatusOnPrMerged('blocked', 'review')).toBe('review');
    expect(targetStatusOnPrMerged('review', 'review')).toBe('review');
    expect(targetStatusOnPrMerged('done', 'review')).toBeNull();
    expect(targetStatusOnPrMerged('cancelled', 'review')).toBeNull();
  });

  it("setting 'done' targets done except done/cancelled which are never touched", () => {
    expect(targetStatusOnPrMerged('backlog', 'done')).toBe('done');
    expect(targetStatusOnPrMerged('in_progress', 'done')).toBe('done');
    expect(targetStatusOnPrMerged('blocked', 'done')).toBe('done');
    expect(targetStatusOnPrMerged('review', 'done')).toBe('done');
    expect(targetStatusOnPrMerged('done', 'done')).toBeNull();
    expect(targetStatusOnPrMerged('cancelled', 'done')).toBeNull();
  });
});

describe('parseGithubPullRequestUrl', () => {
  it('parses owner/repo/number and tolerates trailing paths, query and hash', () => {
    expect(parseGithubPullRequestUrl('https://github.com/acme/api/pull/42')).toEqual({
      owner: 'acme',
      repo: 'api',
      number: 42,
    });
    expect(parseGithubPullRequestUrl('https://github.com/acme/api/pull/42/files')).toEqual({
      owner: 'acme',
      repo: 'api',
      number: 42,
    });
    expect(parseGithubPullRequestUrl('https://github.com/acme/api/pull/42?diff=split#discussion')).toEqual({
      owner: 'acme',
      repo: 'api',
      number: 42,
    });
    expect(parseGithubPullRequestUrl('https://www.github.com/Acme/API/pull/7')).toEqual({
      owner: 'Acme',
      repo: 'API',
      number: 7,
    });
  });

  it('returns null for non-GitHub hosts, non-PR paths and invalid input', () => {
    expect(parseGithubPullRequestUrl('https://gitlab.example.com/acme/api/-/merge_requests/9')).toBeNull();
    expect(parseGithubPullRequestUrl('https://github.com/acme/api/issues/42')).toBeNull();
    expect(parseGithubPullRequestUrl('https://github.com/acme/api/pull/abc')).toBeNull();
    expect(parseGithubPullRequestUrl('https://github.com/acme')).toBeNull();
    expect(parseGithubPullRequestUrl('not a url')).toBeNull();
    expect(parseGithubPullRequestUrl('')).toBeNull();
  });
});
