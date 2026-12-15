import { describe, it, expect } from 'vitest';
import {
  registeredReviewProfiles,
  reviewRequestSelection,
} from '../../src/web/lib/reviewRequest.js';
import type { AgentModelProfile, ModelPolicy } from '../../src/shared/contracts.js';

const PROFILE_A: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['implement', 'research', 'review'],
  pricingSupported: true,
};

const PROFILE_B: AgentModelProfile = {
  ...PROFILE_A,
  profileId: 'profile-B',
  provider: 'anthropic',
  model: 'claude-x-2026-01-01',
};

function agent(id: number, profile: AgentModelProfile | null) {
  return {
    id,
    tokenId: id,
    displayName: `agent-${String(id)}`,
    modelProfile: profile,
  } as Parameters<typeof registeredReviewProfiles>[0][number];
}

describe('registeredReviewProfiles', () => {
  it('dedupes registered profiles by id and ignores agents without one', () => {
    const profiles = registeredReviewProfiles([
      agent(1, PROFILE_A),
      agent(2, PROFILE_A),
      agent(3, null),
      agent(4, PROFILE_B),
    ]);
    expect(profiles.map((p) => p.profileId)).toEqual(['profile-A', 'profile-B']);
  });
});

describe('reviewRequestSelection', () => {
  it('sends no explicit policy when the source carries an exact/inherit policy', () => {
    const source: ModelPolicy = { mode: 'exact', profileId: 'profile-A' };
    const selection = reviewRequestSelection({
      sourceModelPolicy: source,
      profiles: [PROFILE_A, PROFILE_B],
      selectedProfileId: 'profile-B',
    });
    expect(selection).toEqual({ kind: 'server-derived' });
  });

  it('sends an explicit exact policy from the selected registered profile for allowed sources', () => {
    const selection = reviewRequestSelection({
      sourceModelPolicy: { mode: 'allowed', profileIds: ['profile-A'] },
      profiles: [PROFILE_A, PROFILE_B],
      selectedProfileId: 'profile-B',
    });
    expect(selection.kind).toBe('explicit');
    if (selection.kind === 'explicit') {
      expect(selection.modelPolicy).toEqual({
        mode: 'exact',
        profileId: 'profile-B',
        provider: 'anthropic',
        model: 'claude-x-2026-01-01',
        reasoningEffort: 'high',
        pricingSupported: true,
      });
    }
  });

  it('defaults to the first registered profile and blocks honestly when none is registered', () => {
    const withDefault = reviewRequestSelection({
      sourceModelPolicy: undefined,
      profiles: [PROFILE_B],
      selectedProfileId: '',
    });
    expect(withDefault.kind).toBe('explicit');
    if (withDefault.kind === 'explicit') {
      expect(withDefault.modelPolicy).toMatchObject({ profileId: 'profile-B' });
    }

    const empty = reviewRequestSelection({
      sourceModelPolicy: undefined,
      profiles: [],
      selectedProfileId: '',
    });
    expect(empty.kind).toBe('unavailable');
    if (empty.kind === 'unavailable') {
      expect(empty.reason).toMatch(/no.*profile|register/i);
    }
  });
});
