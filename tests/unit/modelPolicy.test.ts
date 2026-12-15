import { describe, expect, it } from 'vitest';
import {
  matchesProfile,
  requiredProfileIds,
  resolveRequiredProfileId,
  modelProfileCapabilityLabel,
  isStrictProfileTask,
} from '../../src/server/lib/modelPolicy.js';
import {
  cycleLimitsSchema,
  modelPolicySchema,
  workOrderSnapshotSchema,
  type WorkOrderSnapshot,
} from '../../src/shared/contracts.js';
import { parseRunnerConfig, RunnerConfigError } from '../../runner/src/config.js';
import { parseCommandTemplate } from '../../runner/src/spawner.js';

describe('matchesProfile (7A strict profile matching)', () => {
  it('inheritance requires the exact parent profile — never a different one', () => {
    expect(matchesProfile({ mode: 'inherit', parent: 'profile-A' }, 'profile-B')).toBe(false);
    expect(matchesProfile({ mode: 'inherit', parent: 'profile-A' }, 'profile-A')).toBe(true);
  });

  it('exact requires the exact profile id', () => {
    expect(matchesProfile({ mode: 'exact', profileId: 'profile-A' }, 'profile-A')).toBe(true);
    expect(matchesProfile({ mode: 'exact', profileId: 'profile-A' }, 'profile-B')).toBe(false);
  });

  it('allowed requires membership in the owner-selected list', () => {
    const policy = { mode: 'allowed' as const, profileIds: ['profile-A', 'profile-B'] };
    expect(matchesProfile(policy, 'profile-B')).toBe(true);
    expect(matchesProfile(policy, 'profile-C')).toBe(false);
  });

  it('an absent or unverified agent profile never matches any policy', () => {
    expect(matchesProfile({ mode: 'exact', profileId: 'profile-A' }, null)).toBe(false);
    expect(matchesProfile({ mode: 'exact', profileId: 'profile-A' }, undefined)).toBe(false);
    expect(matchesProfile({ mode: 'inherit', parent: 'profile-A' }, '')).toBe(false);
    expect(matchesProfile({ mode: 'allowed', profileIds: ['profile-A'] }, null)).toBe(false);
  });

  it('matching is exact string identity: case and aliases are not equivalence', () => {
    // A provider alias or differently-cased id is not evidence of equivalence.
    expect(matchesProfile({ mode: 'exact', profileId: 'profile-A' }, 'Profile-A')).toBe(false);
    expect(matchesProfile({ mode: 'exact', profileId: 'gpt-5.2-2026-01-01' }, 'gpt-5.2')).toBe(false);
    expect(matchesProfile({ mode: 'exact', profileId: 'profile-A' }, 'profile-A ')).toBe(false);
  });

  it('requiredProfileIds and resolveRequiredProfileId resolve each mode', () => {
    expect(requiredProfileIds({ mode: 'inherit', parent: 'profile-A' })).toEqual(['profile-A']);
    expect(requiredProfileIds({ mode: 'exact', profileId: 'profile-B' })).toEqual(['profile-B']);
    expect(requiredProfileIds({ mode: 'allowed', profileIds: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(resolveRequiredProfileId({ mode: 'inherit', parent: 'profile-A' })).toBe('profile-A');
    expect(resolveRequiredProfileId({ mode: 'exact', profileId: 'profile-B' })).toBe('profile-B');
    // A list has no single required identity until an agent matches one entry.
    expect(resolveRequiredProfileId({ mode: 'allowed', profileIds: ['a', 'b'] })).toBeNull();
    expect(requiredProfileIds(undefined)).toEqual([]);
    expect(resolveRequiredProfileId(undefined)).toBeNull();
    expect(matchesProfile(undefined, 'profile-A')).toBe(false);
  });

  it('the capability label names the exact profile id', () => {
    expect(modelProfileCapabilityLabel('profile-A')).toBe('model-profile:profile-A');
  });

  it('important (urgent/high) child and review tasks are the strict inheritance tasks', () => {
    expect(isStrictProfileTask({ kind: 'implement', parentId: 7, priority: 'urgent' })).toBe(true);
    expect(isStrictProfileTask({ kind: 'research', parentId: 7, priority: 'high' })).toBe(true);
    expect(isStrictProfileTask({ kind: 'review', parentId: null, priority: 'high' })).toBe(true);
    // Ordinary-priority sub-issues and ordinary top-level work stay legacy-eligible.
    expect(isStrictProfileTask({ kind: 'implement', parentId: 7, priority: 'none' })).toBe(false);
    expect(isStrictProfileTask({ kind: 'implement', parentId: null, priority: 'urgent' })).toBe(false);
  });
});

describe('modelPolicy and cycleLimits schemas (7A)', () => {
  it('parses all three policy modes', () => {
    expect(modelPolicySchema.parse({ mode: 'inherit', parent: 'profile-A' })).toEqual({
      mode: 'inherit',
      parent: 'profile-A',
    });
    expect(modelPolicySchema.parse({ mode: 'exact', profileId: 'profile-A' })).toEqual({
      mode: 'exact',
      profileId: 'profile-A',
    });
    expect(
      modelPolicySchema.parse({ mode: 'allowed', profileIds: ['profile-A', 'profile-B'] }),
    ).toEqual({ mode: 'allowed', profileIds: ['profile-A', 'profile-B'] });
  });

  it('rejects an empty or duplicated allowed list', () => {
    expect(modelPolicySchema.safeParse({ mode: 'allowed', profileIds: [] }).success).toBe(false);
    expect(
      modelPolicySchema.safeParse({ mode: 'allowed', profileIds: ['a', 'a'] }).success,
    ).toBe(false);
  });

  it('a monetary ceiling requires a currency (never assumed zero)', () => {
    expect(cycleLimitsSchema.safeParse({ maxCostMicros: 100 }).success).toBe(false);
    expect(
      cycleLimitsSchema.safeParse({ maxCostMicros: 100, currency: 'USD' }).success,
    ).toBe(true);
    expect(cycleLimitsSchema.safeParse({ maxWallTimeMs: 60_000 }).success).toBe(true);
  });

  it('snapshots without policy or cycle limits still parse (pre-7A snapshots)', () => {
    const snapshot: WorkOrderSnapshot = workOrderSnapshotSchema.parse({
      objective: 'Ship it',
      description: '',
      criteria: [{ id: 'c1', text: 'Works' }],
      allowedRepositoryIds: [],
      requiredCapabilities: [],
      requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
      requiresHumanReview: true,
      maxAttempts: 3,
      initialBaseCommits: [],
    });
    expect(snapshot.modelPolicy).toBeUndefined();
    expect(snapshot.cycleLimits).toBeUndefined();
  });
});

describe('runner local profile configuration (7A)', () => {
  const baseEnv = {
    RUNNER_API_TOKEN: 'tb_runner_secret',
    RUNNER_AGENT_COMMAND: 'fake-agent {prompt}',
  };

  it('parses a full local model profile from RUNNER_MODEL_* variables', () => {
    const config = parseRunnerConfig({
      ...baseEnv,
      RUNNER_MODEL_PROFILE_ID: 'profile-A',
      RUNNER_MODEL_PROVIDER: 'openai',
      RUNNER_MODEL: 'gpt-5.2-2026-01-01',
      RUNNER_MODEL_REASONING_EFFORT: 'high',
    });
    expect(config.modelProfile).toEqual({
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
      reasoningEffort: 'high',
    });
  });

  it('leaves the profile unset when no RUNNER_MODEL_* variable is present', () => {
    expect(parseRunnerConfig({ ...baseEnv }).modelProfile).toBeUndefined();
  });

  it('refuses a partial local profile instead of guessing the rest', () => {
    expect(() =>
      parseRunnerConfig({ ...baseEnv, RUNNER_MODEL_PROFILE_ID: 'profile-A' }),
    ).toThrow(RunnerConfigError);
    expect(() =>
      parseRunnerConfig({
        ...baseEnv,
        RUNNER_MODEL_PROFILE_ID: 'profile-A',
        RUNNER_MODEL_PROVIDER: 'openai',
      }),
    ).toThrow(/RUNNER_MODEL/);
  });

  it('passes the configured profile to spawner placeholders exactly', () => {
    const argv = parseCommandTemplate(
      'agent --profile={model_profile} --model={model} --provider={model_provider} --reasoning={reasoning_effort}',
      {
        prompt: 'P',
        issueKey: 'IS-1',
        folder: '/work',
        modelProfile: {
          profileId: 'profile-A',
          provider: 'openai',
          model: 'gpt-5.2-2026-01-01',
          reasoningEffort: 'high',
        },
      },
    );
    expect(argv).toEqual([
      'agent',
      '--profile=profile-A',
      '--model=gpt-5.2-2026-01-01',
      '--provider=openai',
      '--reasoning=high',
    ]);
  });
});
