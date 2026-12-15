import type {
  AgentModelProfile,
  ModelPolicy,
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
 * Important child/review tasks are the tasks whose model policy is
 * forced strict at approval (7A): they must inherit an explicitly
 * named parent (controller) profile, or — when no parent identity
 * exists — name an explicit exact profile. The brief does not define
 * "important"; priority is the system's existing importance
 * vocabulary, so important means a child/review task at `urgent` or
 * `high` priority. Ordinary-priority sub-issues keep the legacy
 * policy-less eligibility this codebase already relies on. `review`
 * is checked defensively ahead of the 7C order kind landing.
 */
export function isStrictProfileTask(input: {
  kind: string;
  parentId: number | null;
  priority: string;
}): boolean {
  const childOrReview = input.parentId !== null || input.kind === 'review';
  return childOrReview && (input.priority === 'urgent' || input.priority === 'high');
}

/**
 * Full acquisition gate for one agent against one order: kind allowed
 * by the registered profile (when a profile is declared) and, when
 * the snapshot carries a policy, an exact profile match. Orders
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
  return matchesProfile(policy, profile?.profileId ?? null);
}
