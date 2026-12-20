import { describe, expect, it } from 'vitest';
import {
  matchesProfile,
  requiredProfileIds,
  resolveRequiredProfileId,
  modelProfileCapabilityLabel,
  isStrictProfileTask,
  snapshotTupleFor,
  tupleMatchesProfile,
  agentMatchesModelPolicy,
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

  it('every child/review task is strict regardless of priority (controller ruling)', () => {
    expect(isStrictProfileTask({ kind: 'implement', parentId: 7 })).toBe(true);
    expect(isStrictProfileTask({ kind: 'research', parentId: 7 })).toBe(true);
    expect(isStrictProfileTask({ kind: 'review', parentId: null })).toBe(true);
    expect(isStrictProfileTask({ kind: 'implement', parentId: null })).toBe(false);
    expect(isStrictProfileTask({ kind: 'research', parentId: null })).toBe(false);
  });

  it('snapshot tuples carry the full required identity per mode', () => {
    expect(
      snapshotTupleFor(
        { mode: 'exact', profileId: 'profile-A', provider: 'openai', model: 'gpt-5.2-2026-01-01', reasoningEffort: 'high' },
        'profile-A',
      ),
    ).toEqual({
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
      reasoningEffort: 'high',
    });
    expect(
      snapshotTupleFor({ mode: 'exact', profileId: 'profile-A' }, 'profile-A'),
    ).toBeNull();
    expect(
      snapshotTupleFor(
        {
          mode: 'allowed',
          profileIds: ['profile-A', 'profile-B'],
          profiles: [
            { profileId: 'profile-B', provider: 'anthropic', model: 'claude-opus-4-1' },
          ],
        },
        'profile-B',
      ),
    ).toEqual({ profileId: 'profile-B', provider: 'anthropic', model: 'claude-opus-4-1' });
    expect(
      snapshotTupleFor(
        { mode: 'allowed', profileIds: ['profile-A', 'profile-B'] },
        'profile-B',
      ),
    ).toBeNull();
  });

  it('tuple equality is field-by-field: any differing field mismatches', () => {
    const tuple = {
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
      reasoningEffort: 'high',
    };
    const baseProfile = {
      ...tuple,
      allowedKinds: ['implement' as const],
    };
    expect(tupleMatchesProfile(tuple, baseProfile)).toBe(true);
    expect(tupleMatchesProfile(tuple, { ...baseProfile, profileId: 'profile-B' })).toBe(false);
    expect(tupleMatchesProfile(tuple, { ...baseProfile, provider: 'anthropic' })).toBe(false);
    expect(tupleMatchesProfile(tuple, { ...baseProfile, model: 'gpt-5.2' })).toBe(false);
    expect(tupleMatchesProfile(tuple, { ...baseProfile, reasoningEffort: undefined })).toBe(false);
    expect(tupleMatchesProfile(tuple, { ...baseProfile, reasoningEffort: 'low' })).toBe(false);
    expect(tupleMatchesProfile(null, baseProfile)).toBe(false);
  });

  it('acquisition also refuses a same-id agent whose tuple fields differ', () => {
    const policy = {
      mode: 'exact' as const,
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
    };
    const sameIdWrongModel = {
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.1-2025-01-01',
      allowedKinds: ['implement' as const],
    };
    expect(agentMatchesModelPolicy(policy, sameIdWrongModel, 'implement')).toBe(false);
    expect(
      agentMatchesModelPolicy(policy, { ...sameIdWrongModel, model: 'gpt-5.2-2026-01-01' }, 'implement'),
    ).toBe(true);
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

  it('rejects a partial supplied tuple (provider without model)', () => {
    expect(
      modelPolicySchema.safeParse({ mode: 'exact', profileId: 'profile-A', provider: 'openai' }).success,
    ).toBe(false);
    expect(
      modelPolicySchema.safeParse({
        mode: 'exact',
        profileId: 'profile-A',
        provider: 'openai',
        model: 'gpt-5.2-2026-01-01',
      }).success,
    ).toBe(true);
    expect(
      modelPolicySchema.safeParse({
        mode: 'allowed',
        profileIds: ['profile-A'],
        profiles: [{ profileId: 'profile-B', provider: 'x', model: 'y' }],
      }).success,
    ).toBe(false);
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
    RUNNER_AGENT_ID: '1',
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

  it('blocks a template referencing model placeholders with no configured profile', () => {
    expect(() =>
      parseCommandTemplate('agent --model={model}', {
        prompt: 'P',
        issueKey: 'IS-1',
        folder: '/work',
      }),
    ).toThrow(/no model profile/);
    expect(() =>
      parseCommandTemplate('agent --reasoning={reasoning_effort}', {
        prompt: 'P',
        issueKey: 'IS-1',
        folder: '/work',
      }),
    ).toThrow(/no model profile/);
    // Templates without model placeholders are unchanged.
    expect(
      parseCommandTemplate('agent {prompt}', { prompt: 'P', issueKey: 'IS-1', folder: '/work' }),
    ).toEqual(['agent', 'P']);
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
