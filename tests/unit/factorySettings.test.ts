import { describe, it, expect } from 'vitest';
import { ApiError } from '../../src/web/api/client.js';
import {
  agentFactoryFormFromAgent,
  buildFactoryProfilePayload,
  buildRegisterSkillPackPayload,
  buildUpdateAgentPayload,
  emptyFactoryWorkspaceForm,
  factoryWorkspaceFormFromProfile,
  isFactoryWorkspaceSaveBlocked,
  isMissingFactoryProfile,
  parseCommaList,
} from '../../src/web/lib/factorySettings.js';
import type { AgentModelProfile, ProjectFactoryProfile } from '../../src/shared/contracts.js';

const PROFILE: AgentModelProfile = {
  profileId: 'impl-1',
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'high',
  allowedKinds: ['implement'],
  pricingSupported: true,
};

const PACK = { id: 7, pinSha: 'b'.repeat(40) };

function profile(over: Partial<ProjectFactoryProfile> = {}): ProjectFactoryProfile {
  return {
    projectId: 1,
    skillPackId: PACK.id,
    skillPinSha: PACK.pinSha,
    alwaysOnRulePath: null,
    roleSkillIds: {
      implementer: ['pre-pr-gate'],
      reviewer: ['team-pr-review'],
      qa: [],
    },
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
    ...over,
  };
}

describe('parseCommaList', () => {
  it('trims and drops empty skill ids', () => {
    expect(parseCommaList(' pre-pr-gate , team-pr-review,,  ')).toEqual([
      'pre-pr-gate',
      'team-pr-review',
    ]);
  });
});

describe('isMissingFactoryProfile', () => {
  it('treats GET 404 as an empty form, not a page error', () => {
    expect(isMissingFactoryProfile(new ApiError(404, 'Factory profile for project 1 not found'))).toBe(
      true,
    );
    expect(isMissingFactoryProfile(new ApiError(500, 'Internal server error'))).toBe(false);
    expect(isMissingFactoryProfile(new Error('network'))).toBe(false);
  });
});

describe('isFactoryWorkspaceSaveBlocked', () => {
  it('blocks save after a 500 or network GET so a blank form cannot overwrite a real profile', () => {
    expect(isFactoryWorkspaceSaveBlocked(new ApiError(500, 'Internal server error'))).toBe(true);
    expect(isFactoryWorkspaceSaveBlocked(new Error('Failed to fetch'))).toBe(true);
  });

  it('does not block save after GET 404 or a successful load', () => {
    expect(
      isFactoryWorkspaceSaveBlocked(new ApiError(404, 'Factory profile for project 1 not found')),
    ).toBe(false);
    expect(isFactoryWorkspaceSaveBlocked(null)).toBe(false);
  });
});

describe('buildUpdateAgentPayload', () => {
  it('PATCHes factory role, capacity, and the existing model tuple', () => {
    const form = agentFactoryFormFromAgent({
      factoryRole: 'implementer',
      capacity: 2,
      modelProfile: PROFILE,
    });
    form.model = 'claude-opus-4-6';
    form.reasoningEffort = 'high';
    form.capacity = '3';
    const result = buildUpdateAgentPayload(form, { modelProfile: PROFILE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({
      factoryRole: 'implementer',
      capacity: 3,
      modelProfile: {
        profileId: 'impl-1',
        provider: 'anthropic',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
        allowedKinds: ['implement'],
        pricingSupported: true,
      },
    });
  });

  it('defaults a new reviewer profile to the review task kind', () => {
    const form = agentFactoryFormFromAgent({
      factoryRole: 'reviewer',
      capacity: 1,
      modelProfile: null,
    });
    form.profileId = 'grok-4.7';
    form.provider = 'grok';
    form.model = 'grok-4.7';
    const result = buildUpdateAgentPayload(form, { modelProfile: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.modelProfile?.allowedKinds).toEqual(['review']);
  });

  it('saves edited allowed kinds on an existing profile', () => {
    const form = agentFactoryFormFromAgent({
      factoryRole: 'reviewer',
      capacity: 1,
      modelProfile: PROFILE,
    });
    form.allowedKinds = ['review'];
    const result = buildUpdateAgentPayload(form, { modelProfile: PROFILE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.modelProfile?.allowedKinds).toEqual(['review']);
  });

  it('sends factoryRole null when unset and omits modelProfile when none is declared', () => {
    const form = agentFactoryFormFromAgent({
      factoryRole: null,
      capacity: 1,
      modelProfile: null,
    });
    const result = buildUpdateAgentPayload(form, { modelProfile: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({ factoryRole: null, capacity: 1 });
    expect(result.payload.modelProfile).toBeUndefined();
  });

  it('refuses an empty allowed-kinds list on a declared model profile', () => {
    const form = agentFactoryFormFromAgent({
      factoryRole: 'reviewer',
      capacity: 1,
      modelProfile: PROFILE,
    });
    form.allowedKinds = [];
    const result = buildUpdateAgentPayload(form, { modelProfile: PROFILE });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/allowed task kind/i);
  });

  it('refuses capacity outside 1–16', () => {
    const form = agentFactoryFormFromAgent({
      factoryRole: null,
      capacity: 1,
      modelProfile: null,
    });
    form.capacity = '0';
    const result = buildUpdateAgentPayload(form, { modelProfile: null });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/capacity/i);
  });
});

describe('buildRegisterSkillPackPayload', () => {
  it('accepts https and git@ URLs with a 40-char lowercase pin', () => {
    const https = buildRegisterSkillPackPayload({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    expect(https).toEqual({
      ok: true,
      payload: {
        name: 'agent-skills',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'b'.repeat(40),
      },
    });
    const gitAt = buildRegisterSkillPackPayload({
      name: 'agent-skills',
      gitUrl: 'git@github.com:isatanis/agent-skills.git',
      pinSha: 'c'.repeat(40),
    });
    expect(gitAt.ok).toBe(true);
    const hostless = buildRegisterSkillPackPayload({
      name: 'agent-skills',
      gitUrl: 'https://',
      pinSha: 'b'.repeat(40),
    });
    expect(hostless.ok).toBe(false);
  });

  it('refuses a short or uppercase pin SHA', () => {
    const short = buildRegisterSkillPackPayload({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(39),
    });
    expect(short.ok).toBe(false);
    const upper = buildRegisterSkillPackPayload({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'B'.repeat(40),
    });
    expect(upper.ok).toBe(false);
  });
});

describe('buildFactoryProfilePayload', () => {
  it('sends role skill ids, cycle cap, default start mode, and autoMerge', () => {
    const form = factoryWorkspaceFormFromProfile(profile());
    const result = buildFactoryProfilePayload(form, [PACK]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({
      skillPackId: PACK.id,
      skillPinSha: PACK.pinSha,
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: ['team-pr-review'],
        qa: [],
        refine: [],
        fix: [],
      },
      defaultStartMode: 'autonomous',
      cycleCap: 5,
      alwaysOnRulePath: null,
      requiresIndependentReview: true,
      autoMerge: true,
      qaProfile: null,
      defaultModelPolicy: null,
      refineModelPolicy: null,
      reviewModelPolicy: null,
    });
    expect(result.payload.updatePackPin).toBeUndefined();
  });

  it('builds, round-trips and validates the post-deploy QA profile', () => {
    const form = factoryWorkspaceFormFromProfile(profile());
    form.qaHealthUrl = 'https://app.example.com/healthz';
    form.qaAppUrl = 'https://app.example.com';
    form.qaDeployTimeoutMinutes = '10';
    form.qaNotes = 'Log in as the demo user';
    const built = buildFactoryProfilePayload(form, [PACK]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload.qaProfile).toEqual({
      healthUrl: 'https://app.example.com/healthz',
      appUrl: 'https://app.example.com',
      deployTimeoutMs: 600_000,
      notes: 'Log in as the demo user',
    });
    const again = factoryWorkspaceFormFromProfile(
      profile({ qaProfile: built.payload.qaProfile }),
    );
    expect(again.qaHealthUrl).toBe('https://app.example.com/healthz');
    expect(again.qaDeployTimeoutMinutes).toBe('10');

    form.qaAppUrl = '';
    expect(buildFactoryProfilePayload(form, [PACK]).ok).toBe(false);
    form.qaAppUrl = 'https://app.example.com';
    form.qaDeployTimeoutMinutes = '0';
    expect(buildFactoryProfilePayload(form, [PACK]).ok).toBe(false);
  });

  it('keeps a stored non-exact default model policy when the exact fields stay empty', () => {
    const stored = {
      mode: 'allowed' as const,
      profileIds: ['grok-4.7'],
    };
    const form = factoryWorkspaceFormFromProfile(
      profile({
        requiresIndependentReview: false,
        defaultModelPolicy: stored,
      }),
    );
    expect(form.defaultModelProfileId).toBe('');
    expect(form.defaultModelProvider).toBe('');
    expect(form.defaultModel).toBe('');
    const result = buildFactoryProfilePayload(form, [PACK]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.requiresIndependentReview).toBe(false);
    expect(result.payload.defaultModelPolicy).toEqual(stored);
  });

  it('keeps a stored exact policy reasoning setting on a no-op save', () => {
    const stored = {
      mode: 'exact' as const,
      profileId: 'grok-4.7',
      provider: 'grok',
      model: 'grok-4.7',
      reasoningEffort: 'high',
      pricingSupported: true,
    };
    const form = factoryWorkspaceFormFromProfile(
      profile({
        requiresIndependentReview: true,
        defaultModelPolicy: stored,
      }),
    );
    expect(form.defaultModelReasoningEffort).toBe('high');
    const result = buildFactoryProfilePayload(form, [PACK]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.defaultModelPolicy).toEqual(stored);
  });

  it('sends independent review and an exact default model policy from the form', () => {
    const form = factoryWorkspaceFormFromProfile(
      profile({
        requiresIndependentReview: true,
        defaultModelPolicy: {
          mode: 'exact',
          profileId: 'grok-4.7',
          provider: 'grok',
          model: 'grok-4.7',
        },
      }),
    );
    const result = buildFactoryProfilePayload(form, [PACK]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.requiresIndependentReview).toBe(true);
    expect(result.payload.defaultModelPolicy).toEqual({
      mode: 'exact',
      profileId: 'grok-4.7',
      provider: 'grok',
      model: 'grok-4.7',
    });
  });

  it('sends alwaysOnRulePath when the form sets it', () => {
    const form = factoryWorkspaceFormFromProfile(
      profile({ alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md' }),
    );
    expect(form.alwaysOnRulePath).toBe('skills/agent-onboard/agent-autonomy.md');
    const result = buildFactoryProfilePayload(form, [PACK]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.alwaysOnRulePath).toBe('skills/agent-onboard/agent-autonomy.md');
  });

  it('sends updatePackPin true together with a new skillPinSha', () => {
    const form = factoryWorkspaceFormFromProfile(profile(), [PACK]);
    form.skillPinSha = 'c'.repeat(40);
    const result = buildFactoryProfilePayload(form, [PACK], { pinChangedInSession: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.skillPinSha).toBe('c'.repeat(40));
    expect(result.payload.updatePackPin).toBe(true);
  });

  it('does not send updatePackPin on a no-op save of a stale profile pin', () => {
    const stalePin = 'a'.repeat(40);
    const form = factoryWorkspaceFormFromProfile(profile({ skillPinSha: stalePin }), [PACK]);
    expect(form.skillPinSha).toBe(PACK.pinSha);
    const result = buildFactoryProfilePayload(form, [PACK], { pinChangedInSession: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.updatePackPin).toBeUndefined();
    expect(result.payload.skillPinSha).toBe(PACK.pinSha);
    expect(result.payload.skillPinSha).not.toBe(stalePin);
  });

  it('does not treat a loaded pin that lags the pack as an owner pin change', () => {
    const stalePin = 'a'.repeat(40);
    const form = factoryWorkspaceFormFromProfile(profile({ skillPinSha: stalePin }));
    form.skillPinSha = stalePin;
    const result = buildFactoryProfilePayload(form, [PACK], { pinChangedInSession: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.updatePackPin).toBeUndefined();
    expect(result.payload.skillPinSha).toBe(PACK.pinSha);
  });

  it('starts from an empty form when no profile exists', () => {
    const form = emptyFactoryWorkspaceForm();
    expect(form.skillPackId).toBe('');
    expect(form.defaultStartMode).toBe('autonomous');
    expect(form.cycleCap).toBe('5');
    const result = buildFactoryProfilePayload(form, []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({
      skillPackId: null,
      skillPinSha: null,
      roleSkillIds: { implementer: [], reviewer: [], qa: [], refine: [], fix: [] },
      defaultStartMode: 'autonomous',
      cycleCap: 5,
      alwaysOnRulePath: null,
      requiresIndependentReview: true,
      autoMerge: true,
      qaProfile: null,
      defaultModelPolicy: null,
      refineModelPolicy: null,
      reviewModelPolicy: null,
    });
  });

  it('round-trips the refine model policy and stage skill ids', () => {
    const form = factoryWorkspaceFormFromProfile(profile());
    form.refineSkillIds = 'grilling, domain-modeling';
    form.fixSkillIds = 'own-pr-shepherd';
    form.refineModelProfileId = 'claude-opus';
    form.refineModelProvider = 'anthropic';
    form.refineModel = 'claude-opus-5';
    const built = buildFactoryProfilePayload(form, [PACK]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload.roleSkillIds).toMatchObject({
      refine: ['grilling', 'domain-modeling'],
      fix: ['own-pr-shepherd'],
    });
    expect(built.payload.refineModelPolicy).toEqual({
      mode: 'exact',
      profileId: 'claude-opus',
      provider: 'anthropic',
      model: 'claude-opus-5',
    });
    const again = factoryWorkspaceFormFromProfile(
      profile({
        refineModelPolicy: built.payload.refineModelPolicy ?? null,
        roleSkillIds: { ...profile().roleSkillIds, ...built.payload.roleSkillIds },
      }),
    );
    expect(again.refineModel).toBe('claude-opus-5');
    expect(again.refineSkillIds).toBe('grilling, domain-modeling');

    form.refineModel = '';
    const partial = buildFactoryProfilePayload(form, [PACK]);
    expect(partial.ok).toBe(false);
    if (!partial.ok) expect(partial.error).toContain('refine model policy');
  });

  it('round-trips the review model policy and refuses a partial tuple', () => {
    const form = factoryWorkspaceFormFromProfile(profile());
    form.reviewModelProfileId = 'claude-opus-review';
    form.reviewModelProvider = 'anthropic';
    form.reviewModel = 'claude-opus-5';
    form.reviewModelReasoningEffort = 'high';
    const built = buildFactoryProfilePayload(form, [PACK]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload.reviewModelPolicy).toEqual({
      mode: 'exact',
      profileId: 'claude-opus-review',
      provider: 'anthropic',
      model: 'claude-opus-5',
      reasoningEffort: 'high',
    });
    expect(built.payload.refineModelPolicy).toBeNull();
    const again = factoryWorkspaceFormFromProfile(
      profile({ reviewModelPolicy: built.payload.reviewModelPolicy ?? null }),
    );
    expect(again.reviewModelProfileId).toBe('claude-opus-review');
    expect(again.reviewModel).toBe('claude-opus-5');
    expect(again.reviewModelReasoningEffort).toBe('high');

    form.reviewModel = '';
    const partial = buildFactoryProfilePayload(form, [PACK]);
    expect(partial.ok).toBe(false);
    if (!partial.ok) expect(partial.error).toContain('review model policy');

    const cleared = factoryWorkspaceFormFromProfile(profile());
    const clearedBuilt = buildFactoryProfilePayload(cleared, [PACK]);
    expect(clearedBuilt.ok).toBe(true);
    if (clearedBuilt.ok) expect(clearedBuilt.payload.reviewModelPolicy).toBeNull();
  });
});
