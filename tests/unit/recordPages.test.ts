import { describe, expect, it } from 'vitest';
import {
  defaultRepositoriesLabel,
  parseSettingsSubject,
  projectPath,
  replaceById,
  repositoryPath,
} from '../../src/web/lib/recordPages.js';

describe('record paths', () => {
  it('encodes slugs that contain reserved characters', () => {
    expect(projectPath('web app')).toBe('/projects/web%20app');
    expect(repositoryPath('owner/repo?x')).toBe('/repositories/owner%2Frepo%3Fx');
  });
});

describe('replaceById', () => {
  it('swaps in the saved row and keeps the others', () => {
    const rows = [
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ];
    expect(replaceById(rows, { id: 2, name: 'saved' })).toEqual([rows[0], { id: 2, name: 'saved' }]);
  });
});

describe('defaultRepositoriesLabel', () => {
  const repositories = [
    { id: 1, name: 'web' },
    { id: 2, name: 'api' },
  ];

  it('counts and names the defaults', () => {
    expect(defaultRepositoriesLabel([], repositories)).toBe('No default repositories');
    expect(defaultRepositoriesLabel([2], repositories)).toBe('1 default repository: api');
    expect(defaultRepositoriesLabel([1, 2], repositories)).toBe('2 default repositories: web, api');
  });

  it('falls back to the id for a repository that did not load', () => {
    expect(defaultRepositoriesLabel([9], repositories)).toBe('1 default repository: #9');
  });
});

describe('parseSettingsSubject', () => {
  it('keeps a known subject', () => {
    expect(parseSettingsSubject('agents')).toBe('agents');
  });

  it('falls back to tokens for a missing or unknown subject', () => {
    expect(parseSettingsSubject(null)).toBe('tokens');
    expect(parseSettingsSubject('nope')).toBe('tokens');
  });
});
