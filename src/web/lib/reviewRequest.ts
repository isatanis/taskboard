import type {
  AgentModelProfile,
  ModelPolicy,
} from '../../shared/contracts.js';

/**
 * Pure model behind the owner "request independent review" control
 * (Fix D I10), shared by the component and unit tests — there is no
 * browser harness in this repo, so the selection logic lives here as
 * a pure function over the same data the page already loads.
 *
 * Server rule mirrored honestly: when the source snapshot carries an
 * exact/inherit strict policy, the review reuses that exact tuple
 * server-side and the UI sends NO policy (any explicit different
 * policy is refused 409). When the source is allowed/none, the owner
 * must choose an explicit strict profile from the registered agent
 * profiles; with none registered the control is unavailable with an
 * honest reason instead of a dead-end failure after submitting.
 */

type AgentProfileSource = { modelProfile: AgentModelProfile | null };

/** Registered strict profiles, deduplicated by profile id in first-seen order. */
export function registeredReviewProfiles(
  agents: readonly AgentProfileSource[],
): AgentModelProfile[] {
  const byId = new Map<string, AgentModelProfile>();
  for (const agent of agents) {
    if (agent.modelProfile !== null && !byId.has(agent.modelProfile.profileId)) {
      byId.set(agent.modelProfile.profileId, agent.modelProfile);
    }
  }
  return [...byId.values()];
}

export type ReviewRequestSelection =
  | { kind: 'server-derived' }
  | { kind: 'explicit'; modelPolicy: ModelPolicy }
  | { kind: 'unavailable'; reason: string };

export function reviewRequestSelection(args: {
  sourceModelPolicy: ModelPolicy | undefined;
  profiles: readonly AgentModelProfile[];
  selectedProfileId: string;
}): ReviewRequestSelection {
  const source = args.sourceModelPolicy;
  if (source?.mode === 'exact' || source?.mode === 'inherit') {
    return { kind: 'server-derived' };
  }
  if (args.profiles.length === 0) {
    return {
      kind: 'unavailable',
      reason:
        'No model profiles are registered, so an independent review cannot be requested yet: register an agent with a strict model profile first (the review profile is never lowered to an allowed list).',
    };
  }
  const profile =
    args.profiles.find((p) => p.profileId === args.selectedProfileId) ?? args.profiles[0]!;
  return {
    kind: 'explicit',
    modelPolicy: {
      mode: 'exact',
      profileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      ...(profile.reasoningEffort !== undefined
        ? { reasoningEffort: profile.reasoningEffort }
        : {}),
      ...(profile.pricingSupported !== undefined
        ? { pricingSupported: profile.pricingSupported }
        : {}),
    },
  };
}
