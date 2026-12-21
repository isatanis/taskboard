import { describe, expect, it } from 'vitest';
import {
  startModeSchema,
  factoryRoleSchema,
  updateAgentRequestSchema,
  workOrderSnapshotSchema,
  skillPackSchema,
  projectFactoryProfileSchema,
  registerSkillPackRequestSchema,
  upsertProjectFactoryProfileRequestSchema,
  createIssueRequestSchema,
  workSchema,
} from '../../src/shared/contracts.js';

describe('factory contracts', () => {
  it('defaults are encoded by callers; schemas accept the factory enums', () => {
    expect(startModeSchema.parse('autonomous')).toBe('autonomous');
    expect(factoryRoleSchema.parse('reviewer')).toBe('reviewer');
    expect(
      updateAgentRequestSchema.parse({
        modelProfile: {
          profileId: 'impl-1',
          provider: 'anthropic',
          model: 'claude-opus-4-6',
          reasoningEffort: 'high',
          allowedKinds: ['implement'],
        },
        factoryRole: 'implementer',
        capacity: 2,
      }).capacity,
    ).toBe(2);
  });

  it('snapshot accepts skill pin and cycle cap', () => {
    const parsed = workOrderSnapshotSchema.parse({
      objective: 'Ship factory slice',
      description: '',
      criteria: [{ id: 'c1', text: 'Review loop runs' }],
      allowedRepositoryIds: [1],
      requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: 1 }],
      requiresHumanReview: false,
      maxAttempts: 3,
      skillPin: { packId: 1, sha: 'a'.repeat(40) },
      startMode: 'human_gated',
      factoryCycleCap: 5,
      roleSkillIds: { implementer: ['pre-pr-gate'], reviewer: ['team-pr-review'], qa: [] },
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
    });
    expect(parsed.factoryCycleCap).toBe(5);
    expect(parsed.alwaysOnRulePath).toBe('skills/agent-onboard/agent-autonomy.md');
    expect(parsed.skillPin).toEqual({ packId: 1, sha: 'a'.repeat(40) });
    expect(parsed.startMode).toBe('human_gated');
  });

  it('old snapshots without factory fields still parse', () => {
    const parsed = workOrderSnapshotSchema.parse({
      objective: 'Ship factory slice',
      description: '',
      criteria: [{ id: 'c1', text: 'Review loop runs' }],
      allowedRepositoryIds: [1],
      requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: 1 }],
      requiresHumanReview: false,
      maxAttempts: 3,
    });
    expect(parsed.skillPin).toBeUndefined();
    expect(parsed.startMode).toBeUndefined();
    expect(parsed.factoryCycleCap).toBeUndefined();
    expect(parsed.roleSkillIds).toBeUndefined();
    expect(parsed.alwaysOnRulePath).toBeUndefined();
  });

  it('skill pack and factory profile schemas accept stored rows', () => {
    expect(
      skillPackSchema.parse({
        id: 1,
        name: 'agent-skills',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'a'.repeat(40),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }).pinSha,
    ).toBe('a'.repeat(40));
    expect(
      projectFactoryProfileSchema.parse({
        projectId: 1,
        skillPackId: 1,
        skillPinSha: 'a'.repeat(40),
        alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
        roleSkillIds: { implementer: ['pre-pr-gate'], reviewer: ['team-pr-review'], qa: [] },
        defaultStartMode: 'autonomous',
        defaultModelPolicy: null,
        refineModelPolicy: null,
        reviewModelPolicy: null,
        cycleCap: 5,
        wallTimeCapMs: null,
        requiresIndependentReview: true,
        autoMerge: true,
        qaProfile: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }).cycleCap,
    ).toBe(5);
  });

  it('skill pack register and factory profile upsert request schemas validate input', () => {
    expect(
      registerSkillPackRequestSchema.parse({
        name: 'agent-skills',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'b'.repeat(40),
      }).gitUrl,
    ).toBe('https://github.com/isatanis/agent-skills.git');
    expect(
      registerSkillPackRequestSchema.parse({
        name: 'agent-skills',
        gitUrl: 'git@github.com:isatanis/agent-skills.git',
        pinSha: 'a'.repeat(40),
      }).pinSha,
    ).toBe('a'.repeat(40));
    expect(() =>
      registerSkillPackRequestSchema.parse({
        name: 'agent-skills',
        gitUrl: 'http://github.com/isatanis/agent-skills.git',
        pinSha: 'b'.repeat(40),
      }),
    ).toThrow();
    expect(() =>
      registerSkillPackRequestSchema.parse({
        name: 'agent-skills',
        gitUrl: 'https://',
        pinSha: 'b'.repeat(40),
      }),
    ).toThrow();
    expect(() =>
      registerSkillPackRequestSchema.parse({
        name: 'agent-skills',
        gitUrl: 'git@',
        pinSha: 'b'.repeat(40),
      }),
    ).toThrow();
    expect(() =>
      registerSkillPackRequestSchema.parse({
        name: 'agent-skills',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'B'.repeat(40),
      }),
    ).toThrow();
    expect(
      upsertProjectFactoryProfileRequestSchema.parse({
        skillPackId: 1,
        skillPinSha: 'b'.repeat(40),
        roleSkillIds: { implementer: ['pre-pr-gate'], reviewer: ['team-pr-review'], qa: [] },
        updatePackPin: true,
      }).updatePackPin,
    ).toBe(true);
  });

  it('issue create and work payloads accept factory fields', () => {
    expect(
      createIssueRequestSchema.parse({
        projectId: 1,
        title: 'Factory start',
        startMode: 'human_gated',
      }).startMode,
    ).toBe('human_gated');
    expect(
      workSchema.parse({
        runId: 1,
        orderId: 2,
        issueKey: 'IS-1',
        attempt: 1,
        expiresAt: '2026-01-01T00:00:00.000Z',
        scopeVersion: 1,
        contextVersion: 1,
        prompt: 'do the work',
        repositories: [],
        projectSlug: 'infra',
        factoryRole: 'implementer',
        skillIndex: {
          role: 'implementer',
          alwaysOnRulePath: null,
          skillIds: ['pre-pr-gate'],
          pinSha: 'a'.repeat(40),
        },
      }).projectSlug,
    ).toBe('infra');
  });
});
