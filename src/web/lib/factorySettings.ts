import type {
  AgentModelProfile,
  FactoryRole,
  ProjectFactoryProfile,
  QaProfile,
  RegisterSkillPackRequest,
  StartMode,
  UpdateAgentRequest,
  UpsertProjectFactoryProfileRequest,
  WorkOrderKind,
} from '../../shared/contracts.js';
import { qaProfileSchema } from '../../shared/contracts.js';
import { ApiError } from '../api/client.js';

export const FACTORY_ROLES: FactoryRole[] = ['implementer', 'reviewer', 'qa'];
export const START_MODES: StartMode[] = ['autonomous', 'human_gated'];
export const PROFILE_KINDS: WorkOrderKind[] = ['implement', 'research', 'refine', 'review', 'qa'];

const PIN_SHA = /^[0-9a-f]{40}$/;

export function parseCommaList(text: string): string[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

export function joinCommaList(ids: readonly string[]): string {
  return ids.join(', ');
}

export function isMissingFactoryProfile(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

/**
 * GET 404 is an empty, saveable form. Any other GET failure must block
 * save so a blank form cannot PUT over a real profile.
 */
export function isFactoryWorkspaceSaveBlocked(err: unknown | null): boolean {
  if (err == null) return false;
  return !isMissingFactoryProfile(err);
}

export type AgentFactoryForm = {
  factoryRole: string;
  profileId: string;
  provider: string;
  model: string;
  reasoningEffort: string;
  capacity: string;
  allowedKinds: WorkOrderKind[];
};

function defaultAllowedKinds(role: string): WorkOrderKind[] {
  if (role === 'reviewer') return ['review'];
  if (role === 'qa') return ['qa'];
  return ['implement', 'research', 'refine'];
}

export function agentFactoryFormFromAgent(agent: {
  factoryRole: FactoryRole | null;
  capacity: number;
  modelProfile: AgentModelProfile | null;
}): AgentFactoryForm {
  return {
    factoryRole: agent.factoryRole ?? '',
    profileId: agent.modelProfile?.profileId ?? '',
    provider: agent.modelProfile?.provider ?? '',
    model: agent.modelProfile?.model ?? '',
    reasoningEffort: agent.modelProfile?.reasoningEffort ?? '',
    capacity: String(agent.capacity),
    allowedKinds: agent.modelProfile?.allowedKinds ?? defaultAllowedKinds(agent.factoryRole ?? ''),
  };
}

export type BuildResult<T> = { ok: true; payload: T } | { ok: false; error: string };

export function buildUpdateAgentPayload(
  form: AgentFactoryForm,
  existing: { modelProfile: AgentModelProfile | null },
): BuildResult<UpdateAgentRequest> {
  const capacity = Number(form.capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 16) {
    return { ok: false, error: 'Slots (capacity) must be between 1 and 16.' };
  }
  if (form.factoryRole !== '' && !FACTORY_ROLES.includes(form.factoryRole as FactoryRole)) {
    return { ok: false, error: 'Choose a factory role or leave unset.' };
  }

  const profileId = form.profileId.trim();
  const provider = form.provider.trim();
  const model = form.model.trim();
  const reasoningEffort = form.reasoningEffort.trim();
  const hasAnyModelField =
    profileId !== '' || provider !== '' || model !== '' || reasoningEffort !== '';

  let modelProfile: UpdateAgentRequest['modelProfile'];
  if (hasAnyModelField) {
    if (profileId === '' || provider === '' || model === '') {
      return {
        ok: false,
        error: 'A model profile needs a profile id, the provider, and the exact model/version it runs.',
      };
    }
    const allowedKinds = form.allowedKinds.filter((kind) => PROFILE_KINDS.includes(kind));
    if (allowedKinds.length === 0) {
      return { ok: false, error: 'Choose at least one allowed task kind.' };
    }
    modelProfile = {
      profileId,
      provider,
      model,
      allowedKinds,
      ...(reasoningEffort !== '' ? { reasoningEffort } : {}),
      ...(existing.modelProfile?.pricingSupported !== undefined
        ? { pricingSupported: existing.modelProfile.pricingSupported }
        : {}),
    };
  }

  return {
    ok: true,
    payload: {
      factoryRole: form.factoryRole === '' ? null : (form.factoryRole as FactoryRole),
      capacity,
      ...(modelProfile !== undefined ? { modelProfile } : {}),
    },
  };
}

export type SkillPackForm = {
  name: string;
  gitUrl: string;
  pinSha: string;
};

export function buildRegisterSkillPackPayload(form: SkillPackForm): BuildResult<RegisterSkillPackRequest> {
  const name = form.name.trim();
  const gitUrl = form.gitUrl.trim();
  const pinSha = form.pinSha.trim();
  if (name === '') return { ok: false, error: 'Name is required' };
  if (gitUrl === '') return { ok: false, error: 'Git URL is required' };
  if (!gitUrl.startsWith('https://') && !gitUrl.startsWith('git@')) {
    return { ok: false, error: 'Git URL must be an https:// or git@ URL' };
  }
  const hostOk = gitUrl.startsWith('https://')
    ? (() => {
        try {
          const parsed = new URL(gitUrl);
          return parsed.protocol === 'https:' && parsed.hostname.length > 0;
        } catch {
          return false;
        }
      })()
    : /^git@[^:\s/]+[:/].+/.test(gitUrl);
  if (!hostOk) {
    return { ok: false, error: 'Git URL must include a host' };
  }
  if (!PIN_SHA.test(pinSha)) {
    return { ok: false, error: 'Pin SHA must be 40 lowercase hex characters' };
  }
  return { ok: true, payload: { name, gitUrl, pinSha } };
}

export type FactoryWorkspaceForm = {
  skillPackId: string;
  skillPinSha: string;
  implementerSkillIds: string;
  reviewerSkillIds: string;
  qaSkillIds: string;
  refineSkillIds: string;
  fixSkillIds: string;
  alwaysOnRulePath: string;
  cycleCap: string;
  defaultStartMode: StartMode;
  requiresIndependentReview: boolean;
  autoMerge: boolean;
  qaHealthUrl: string;
  qaAppUrl: string;
  qaDeployTimeoutMinutes: string;
  qaNotes: string;
  defaultModelProfileId: string;
  defaultModelProvider: string;
  defaultModel: string;
  defaultModelReasoningEffort: string;
  preservedDefaultModelPolicy: ProjectFactoryProfile['defaultModelPolicy'];
  refineModelProfileId: string;
  refineModelProvider: string;
  refineModel: string;
  refineModelReasoningEffort: string;
  preservedRefineModelPolicy: ProjectFactoryProfile['refineModelPolicy'];
  reviewModelProfileId: string;
  reviewModelProvider: string;
  reviewModel: string;
  reviewModelReasoningEffort: string;
  preservedReviewModelPolicy: ProjectFactoryProfile['reviewModelPolicy'];
};

type ExactPolicyFields = { profileId: string; provider: string; model: string; reasoning: string };

function exactPolicyFields(policy: ProjectFactoryProfile['defaultModelPolicy']): ExactPolicyFields {
  return policy?.mode === 'exact'
    ? {
        profileId: policy.profileId,
        provider: policy.provider ?? '',
        model: policy.model ?? '',
        reasoning: policy.reasoningEffort ?? '',
      }
    : { profileId: '', provider: '', model: '', reasoning: '' };
}

/**
 * Exact-policy fields back to a policy. All blank keeps a non-exact stored
 * policy (allowed/inherit) untouched and otherwise clears it; a partial
 * exact tuple is refused.
 */
function buildExactPolicy(
  fields: ExactPolicyFields,
  stored: ProjectFactoryProfile['defaultModelPolicy'],
  label: string,
): BuildResult<ProjectFactoryProfile['defaultModelPolicy']> {
  const profileId = fields.profileId.trim();
  const provider = fields.provider.trim();
  const model = fields.model.trim();
  const reasoning = fields.reasoning.trim();
  if (profileId === '' && provider === '' && model === '' && reasoning === '') {
    return {
      ok: true,
      payload: stored !== null && stored.mode !== 'exact' ? stored : null,
    };
  }
  if (profileId === '' || provider === '' || model === '') {
    return {
      ok: false,
      error: `A ${label} model policy needs a profile id, the provider, and the exact model/version.`,
    };
  }
  const sameExactIdentity =
    stored !== null &&
    stored.mode === 'exact' &&
    stored.profileId === profileId &&
    (stored.provider ?? '') === provider &&
    (stored.model ?? '') === model &&
    (stored.reasoningEffort ?? '') === reasoning;
  return {
    ok: true,
    payload: {
      mode: 'exact',
      profileId,
      provider,
      model,
      ...(reasoning !== '' ? { reasoningEffort: reasoning } : {}),
      ...(sameExactIdentity && stored.pricingSupported !== undefined
        ? { pricingSupported: stored.pricingSupported }
        : {}),
    },
  };
}

function qaFieldsFromProfile(
  qaProfile: unknown,
): Pick<
  FactoryWorkspaceForm,
  'qaHealthUrl' | 'qaAppUrl' | 'qaDeployTimeoutMinutes' | 'qaNotes'
> {
  const parsed = qaProfileSchema.safeParse(qaProfile);
  if (!parsed.success) {
    return { qaHealthUrl: '', qaAppUrl: '', qaDeployTimeoutMinutes: '15', qaNotes: '' };
  }
  return {
    qaHealthUrl: parsed.data.healthUrl,
    qaAppUrl: parsed.data.appUrl,
    qaDeployTimeoutMinutes: String(parsed.data.deployTimeoutMs / 60_000),
    qaNotes: parsed.data.notes ?? '',
  };
}

export function emptyFactoryWorkspaceForm(): FactoryWorkspaceForm {
  return {
    skillPackId: '',
    skillPinSha: '',
    implementerSkillIds: '',
    reviewerSkillIds: '',
    qaSkillIds: '',
    refineSkillIds: '',
    fixSkillIds: '',
    alwaysOnRulePath: '',
    cycleCap: '5',
    defaultStartMode: 'autonomous',
    requiresIndependentReview: true,
    autoMerge: true,
    ...qaFieldsFromProfile(null),
    defaultModelProfileId: '',
    defaultModelProvider: '',
    defaultModel: '',
    defaultModelReasoningEffort: '',
    preservedDefaultModelPolicy: null,
    refineModelProfileId: '',
    refineModelProvider: '',
    refineModel: '',
    refineModelReasoningEffort: '',
    preservedRefineModelPolicy: null,
    reviewModelProfileId: '',
    reviewModelProvider: '',
    reviewModel: '',
    reviewModelReasoningEffort: '',
    preservedReviewModelPolicy: null,
  };
}

export function factoryWorkspaceFormFromProfile(
  profile: ProjectFactoryProfile,
  packs: readonly { id: number; pinSha: string }[] = [],
): FactoryWorkspaceForm {
  const pack =
    profile.skillPackId == null ? undefined : packs.find((row) => row.id === profile.skillPackId);
  const defaultFields = exactPolicyFields(profile.defaultModelPolicy);
  const refineFields = exactPolicyFields(profile.refineModelPolicy);
  const reviewFields = exactPolicyFields(profile.reviewModelPolicy);
  return {
    skillPackId: profile.skillPackId == null ? '' : String(profile.skillPackId),
    // A profile pin that lags the shared pack must not be offered as a
    // saveable value — adopt the pack pin so a no-op save cannot revert it.
    skillPinSha: pack !== undefined ? pack.pinSha : (profile.skillPinSha ?? ''),
    implementerSkillIds: joinCommaList(profile.roleSkillIds.implementer),
    reviewerSkillIds: joinCommaList(profile.roleSkillIds.reviewer),
    qaSkillIds: joinCommaList(profile.roleSkillIds.qa),
    refineSkillIds: joinCommaList(profile.roleSkillIds.refine ?? []),
    fixSkillIds: joinCommaList(profile.roleSkillIds.fix ?? []),
    alwaysOnRulePath: profile.alwaysOnRulePath ?? '',
    cycleCap: String(profile.cycleCap),
    defaultStartMode: profile.defaultStartMode,
    requiresIndependentReview: profile.requiresIndependentReview,
    autoMerge: profile.autoMerge,
    ...qaFieldsFromProfile(profile.qaProfile),
    defaultModelProfileId: defaultFields.profileId,
    defaultModelProvider: defaultFields.provider,
    defaultModel: defaultFields.model,
    defaultModelReasoningEffort: defaultFields.reasoning,
    preservedDefaultModelPolicy: profile.defaultModelPolicy,
    refineModelProfileId: refineFields.profileId,
    refineModelProvider: refineFields.provider,
    refineModel: refineFields.model,
    refineModelReasoningEffort: refineFields.reasoning,
    preservedRefineModelPolicy: profile.refineModelPolicy,
    reviewModelProfileId: reviewFields.profileId,
    reviewModelProvider: reviewFields.provider,
    reviewModel: reviewFields.model,
    reviewModelReasoningEffort: reviewFields.reasoning,
    preservedReviewModelPolicy: profile.reviewModelPolicy,
  };
}

export function buildFactoryProfilePayload(
  form: FactoryWorkspaceForm,
  packs: readonly { id: number; pinSha: string }[],
  options: { pinChangedInSession?: boolean } = {},
): BuildResult<UpsertProjectFactoryProfileRequest> {
  const cycleCap = Number(form.cycleCap);
  if (!Number.isInteger(cycleCap) || cycleCap < 1 || cycleCap > 20) {
    return { ok: false, error: 'Cycle cap must be between 1 and 20.' };
  }
  if (form.skillPackId !== '') {
    const id = Number(form.skillPackId);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, error: 'Choose a skill pack or leave unset.' };
    }
  }
  const qaHealthUrl = form.qaHealthUrl.trim();
  const qaAppUrl = form.qaAppUrl.trim();
  let qaProfile: QaProfile | null = null;
  if (qaHealthUrl !== '' || qaAppUrl !== '') {
    const minutes = Number(form.qaDeployTimeoutMinutes);
    const parsedQa = qaProfileSchema.safeParse({
      healthUrl: qaHealthUrl,
      appUrl: qaAppUrl,
      deployTimeoutMs: Math.round(minutes * 60_000),
      ...(form.qaNotes.trim() !== '' ? { notes: form.qaNotes.trim() } : {}),
    });
    if (!Number.isFinite(minutes) || !parsedQa.success) {
      return {
        ok: false,
        error:
          'Post-deploy QA needs a health URL and an app URL (https://…), a deploy timeout of 1 to 60 minutes, and notes under 2000 characters.',
      };
    }
    qaProfile = parsedQa.data;
  }
  const pin = form.skillPinSha.trim();
  if (pin !== '' && !PIN_SHA.test(pin)) {
    return { ok: false, error: 'Pin SHA must be 40 lowercase hex characters' };
  }

  const skillPackId = form.skillPackId === '' ? null : Number(form.skillPackId);
  const pack = skillPackId === null ? undefined : packs.find((row) => row.id === skillPackId);
  const payload: UpsertProjectFactoryProfileRequest = {
    skillPackId,
    roleSkillIds: {
      implementer: parseCommaList(form.implementerSkillIds),
      reviewer: parseCommaList(form.reviewerSkillIds),
      qa: parseCommaList(form.qaSkillIds),
      refine: parseCommaList(form.refineSkillIds),
      fix: parseCommaList(form.fixSkillIds),
    },
    defaultStartMode: form.defaultStartMode,
    cycleCap,
    alwaysOnRulePath: form.alwaysOnRulePath.trim() === '' ? null : form.alwaysOnRulePath.trim(),
    requiresIndependentReview: form.requiresIndependentReview,
    autoMerge: form.autoMerge,
    qaProfile,
  };

  const defaultPolicy = buildExactPolicy(
    {
      profileId: form.defaultModelProfileId,
      provider: form.defaultModelProvider,
      model: form.defaultModel,
      reasoning: form.defaultModelReasoningEffort,
    },
    form.preservedDefaultModelPolicy,
    'default',
  );
  if (!defaultPolicy.ok) return defaultPolicy;
  payload.defaultModelPolicy = defaultPolicy.payload;
  const refinePolicy = buildExactPolicy(
    {
      profileId: form.refineModelProfileId,
      provider: form.refineModelProvider,
      model: form.refineModel,
      reasoning: form.refineModelReasoningEffort,
    },
    form.preservedRefineModelPolicy,
    'refine',
  );
  if (!refinePolicy.ok) return refinePolicy;
  payload.refineModelPolicy = refinePolicy.payload;
  const reviewPolicy = buildExactPolicy(
    {
      profileId: form.reviewModelProfileId,
      provider: form.reviewModelProvider,
      model: form.reviewModel,
      reasoning: form.reviewModelReasoningEffort,
    },
    form.preservedReviewModelPolicy,
    'review',
  );
  if (!reviewPolicy.ok) return reviewPolicy;
  // The server accepts only an exact review policy; a stored non-exact one cannot exist.
  payload.reviewModelPolicy =
    reviewPolicy.payload?.mode === 'exact' ? reviewPolicy.payload : null;

  if (skillPackId === null) {
    payload.skillPinSha = null;
  } else if (options.pinChangedInSession === true && pin !== '') {
    payload.skillPinSha = pin;
    if (pack !== undefined && pin !== pack.pinSha) {
      payload.updatePackPin = true;
    }
  } else if (pack !== undefined) {
    payload.skillPinSha = pack.pinSha;
  } else if (pin !== '') {
    payload.skillPinSha = pin;
  }

  return { ok: true, payload };
}
