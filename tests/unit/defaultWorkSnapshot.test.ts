import { describe, expect, it } from 'vitest';
import { buildDefaultWorkSnapshot } from '../../src/server/lib/defaultWorkSnapshot.js';

describe('buildDefaultWorkSnapshot', () => {
  it('uses the issue title and a completion criterion when acceptance is empty', () => {
    const result = buildDefaultWorkSnapshot({
      title: 'Add markdown editor',
      descriptionMd: 'Need a real editor.',
      acceptanceCriteriaMd: null,
      repositoryIds: [],
    });
    expect(result.kind).toBe('research');
    expect(result.snapshot.objective).toBe('Add markdown editor');
    expect(result.snapshot.description).toBe('Need a real editor.');
    expect(result.snapshot.criteria).toEqual([
      { id: 'c1', text: 'Add markdown editor is complete' },
    ]);
    expect(result.snapshot.allowedRepositoryIds).toEqual([]);
    expect(result.snapshot.requiredArtifactRoles).toEqual([{ role: 'report', kind: 'report' }]);
    expect(result.snapshot.requiresHumanReview).toBe(false);
    expect(result.snapshot.requiresIndependentReview).toBe(false);
    expect(result.snapshot.modelPolicy).toBeUndefined();
    expect(result.snapshot.cycleLimits).toBeUndefined();
  });

  it('parses acceptance lines and builds implement artifacts from repositories', () => {
    const result = buildDefaultWorkSnapshot({
      title: 'Ship editor',
      descriptionMd: '',
      acceptanceCriteriaMd: 'Editor saves markdown\nc2: Preview matches source',
      repositoryIds: [1, 4],
    });
    expect(result.kind).toBe('implement');
    expect(result.snapshot.allowedRepositoryIds).toEqual([1, 4]);
    expect(result.snapshot.criteria).toEqual([
      { id: 'c1', text: 'Editor saves markdown' },
      { id: 'c2', text: 'Preview matches source' },
    ]);
    expect(result.snapshot.requiredArtifactRoles).toEqual([
      { role: 'pr-1', kind: 'pr', repositoryId: 1 },
      { role: 'pr-4', kind: 'pr', repositoryId: 4 },
    ]);
  });

  it('rewrites colliding acceptance ids so every criterion id stays unique', () => {
    const result = buildDefaultWorkSnapshot({
      title: 'Ship editor',
      descriptionMd: '',
      acceptanceCriteriaMd: 'c2: First requirement\nc2: Second requirement\nPlain third line',
      repositoryIds: [],
    });
    expect(result.snapshot.criteria.map((criterion) => criterion.id)).toEqual(['c2', 'c1', 'c3']);
    expect(new Set(result.snapshot.criteria.map((criterion) => criterion.id)).size).toBe(3);
  });

  it('uses a single pr role when the issue has one repository', () => {
    const result = buildDefaultWorkSnapshot({
      title: 'Ship editor',
      descriptionMd: '',
      acceptanceCriteriaMd: null,
      repositoryIds: [7],
    });
    expect(result.kind).toBe('implement');
    expect(result.snapshot.requiredArtifactRoles).toEqual([
      { role: 'pr', kind: 'pr', repositoryId: 7 },
    ]);
  });
});
