import type {
  AgentModelProfile,
  ModelPolicy,
  ModelProfileTuple,
  WorkOrderKind,
} from '../../shared/contracts.js';

/**
 * Strict model-profile matching (7A). Pure identity comparison:
 * a policy matches only the exact profile id(s) it names. A provider
 * alias, a differently-cased id, or an undeclared (null) profile is
 * never evidence of equivalence, and there is no fallback chain —
 * an unavailable required profile simply receives no work.
 */
export function matchesProfile(
  policy: ModelPolicy | undefined | null,
  profileId: string | null | undefined,
): boolean {
  if (policy === undefined || policy === null) return false;
  if (profileId === null || profileId === undefined || profileId === '') return false;
  switch (policy.mode) {
    case 'inherit':
      return profileId === policy.parent;
    case 'exact':
      return profileId === policy.profileId;
    case 'allowed':
      return policy.profileIds.includes(profileId);
  }
}

/** Every profile id a policy could accept (empty when unrestricted). */
export function requiredProfileIds(policy: ModelPolicy | undefined | null): string[] {
  if (policy === undefined || policy === null) return [];
  switch (policy.mode) {
    case 'inherit':
      return [policy.parent];
    case 'exact':
      return [policy.profileId];
    case 'allowed':
      return [...policy.profileIds];
  }
}

/**
 * The single profile a policy requires, when it names exactly one.
 * An `allowed` list resolves only once an agent matches one entry.
 */
export function resolveRequiredProfileId(
  policy: ModelPolicy | undefined | null,
): string | null {
  if (policy === undefined || policy === null) return null;
  switch (policy.mode) {
    case 'inherit':
      return policy.parent;
    case 'exact':
      return policy.profileId;
    case 'allowed':
      return null;
  }
}

/** Human-readable requirement for refusal/wait messages. */
export function describeModelPolicyRequirement(
  policy: ModelPolicy | undefined | null,
): string {
  if (policy === undefined || policy === null) return 'no required model profile';
  switch (policy.mode) {
    case 'inherit':
      return `inherited profile ${policy.parent}`;
    case 'exact':
      return `profile ${policy.profileId}`;
    case 'allowed':
      return `one of profiles ${policy.profileIds.join(', ')}`;
  }
}

/**
 * The capability label a registered profile derives (7A): the exact
 * profile identity rides in `capabilityLabels` alongside the
 * operator-declared labels, so label-based consumers see it too.
 */
export function modelProfileCapabilityLabel(profileId: string): string {
  return `model-profile:${profileId}`;
}

/**
 * Every child (sub-issue) and review order is strict at approval
 * (7A review, controller ruling: priority-independent). Such orders
 * must snapshot `inherit` with an explicit parent (controller)
 * profile, or — when no parent identity exists — an explicit
 * `exact` profile. Non-managed projects never reach this gate (their
 * approvals are refused earlier), so legacy eligibility is unchanged
 * there. `review` is checked defensively ahead of the 7C kind.
 */
export function isStrictProfileTask(input: {
  kind: string;
  parentId: number | null;
}): boolean {
  return input.parentId !== null || input.kind === 'review';
}

/** The identity tuple a registered profile carries. */
export function tupleFromProfile(
  profile: AgentModelProfile | null | undefined,
): ModelProfileTuple | null {
  if (profile === null || profile === undefined) return null;
  return {
    profileId: profile.profileId,
    provider: profile.provider,
    model: profile.model,
    ...(profile.reasoningEffort !== undefined
      ? { reasoningEffort: profile.reasoningEffort }
      : {}),
    ...(profile.pricingSupported !== undefined
      ? { pricingSupported: profile.pricingSupported }
      : {}),
  };
}

/**
 * The full tuple stored in the snapshot policy for one matched
 * profile id, when the snapshot carries a complete tuple for it
 * (7A review C1). Returns null for id-only policies (pre-review
 * snapshots, or `allowed` entries approval could not resolve) —
 * callers then fall back to the matched agent's registered tuple.
 */
export function snapshotTupleFor(
  policy: ModelPolicy | undefined | null,
  matchedProfileId: string | null | undefined,
): ModelProfileTuple | null {
  if (policy === undefined || policy === null) return null;
  if (matchedProfileId === null || matchedProfileId === undefined || matchedProfileId === '') {
    return null;
  }
  switch (policy.mode) {
    case 'inherit': {
      if (policy.parent !== matchedProfileId) return null;
      if (policy.provider === undefined || policy.model === undefined) return null;
      return {
        profileId: policy.parent,
        provider: policy.provider,
        model: policy.model,
        ...(policy.reasoningEffort !== undefined
          ? { reasoningEffort: policy.reasoningEffort }
          : {}),
        ...(policy.pricingSupported !== undefined
          ? { pricingSupported: policy.pricingSupported }
          : {}),
      };
    }
    case 'exact': {
      if (policy.profileId !== matchedProfileId) return null;
      if (policy.provider === undefined || policy.model === undefined) return null;
      return {
        profileId: policy.profileId,
        provider: policy.provider,
        model: policy.model,
        ...(policy.reasoningEffort !== undefined
          ? { reasoningEffort: policy.reasoningEffort }
          : {}),
        ...(policy.pricingSupported !== undefined
          ? { pricingSupported: policy.pricingSupported }
          : {}),
      };
    }
    case 'allowed': {
      const entry = (policy.profiles ?? []).find((p) => p.profileId === matchedProfileId);
      return entry ?? null;
    }
  }
}

/**
 * Field-by-field tuple equality for spawn-time verification (C1):
 * profile id, provider, exact model and reasoning setting must all
 * be identical. `pricingSupported` is an operator assertion recorded
 * at approval, not runtime identity, and is not compared here.
 */
export function tupleMatchesProfile(
  tuple: ModelProfileTuple | null | undefined,
  profile: AgentModelProfile | null | undefined,
): boolean {
  if (tuple === null || tuple === undefined) return false;
  if (profile === null || profile === undefined) return false;
  return (
    tuple.profileId === profile.profileId &&
    tuple.provider === profile.provider &&
    tuple.model === profile.model &&
    (tuple.reasoningEffort ?? undefined) === (profile.reasoningEffort ?? undefined)
  );
}

/**
 * The tuple a run must satisfy: the snapshot-stored tuple for the
 * matched profile when present, else the matched agent's registered
 * tuple (the only source for id-only snapshot entries).
 */
export function requiredTupleForRun(
  policy: ModelPolicy | undefined | null,
  matchedProfileId: string | null | undefined,
  fallbackProfile: AgentModelProfile | null | undefined,
): ModelProfileTuple | null {
  const stored = snapshotTupleFor(policy, matchedProfileId);
  if (stored !== null) return stored;
  if (
    fallbackProfile !== null &&
    fallbackProfile !== undefined &&
    matchedProfileId !== null &&
    matchedProfileId !== undefined &&
    fallbackProfile.profileId === matchedProfileId
  ) {
    return tupleFromProfile(fallbackProfile);
  }
  return null;
}

/**
 * Full acquisition gate for one agent against one order: kind allowed
 * by the registered profile (when a profile is declared); when the
 * snapshot carries a policy, an exact id match — and, where the
 * snapshot stored a full tuple for that id, field-by-field tuple
 * equality against the agent's registered profile (C1). Orders
 * without a policy keep legacy eligibility for profile-less agents.
 */
export function agentMatchesModelPolicy(
  policy: ModelPolicy | undefined | null,
  profile: AgentModelProfile | null | undefined,
  kind: WorkOrderKind,
): boolean {
  if (profile !== null && profile !== undefined) {
    if (!profile.allowedKinds.includes(kind)) return false;
  }
  if (policy === undefined || policy === null) return true;
  if (!matchesProfile(policy, profile?.profileId ?? null)) return false;
  const stored = snapshotTupleFor(policy, profile?.profileId ?? null);
  if (stored !== null) return tupleMatchesProfile(stored, profile);
  return true;
}
