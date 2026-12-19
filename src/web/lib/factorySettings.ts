import type {
  AgentModelProfile,
  FactoryRole,
  ProjectFactoryProfile,
  RegisterSkillPackRequest,
  StartMode,
  UpdateAgentRequest,
  UpsertProjectFactoryProfileRequest,
} from '../../shared/contracts.js';
import { ApiError } from '../api/client.js';

export const FACTORY_ROLES: FactoryRole[] = ['implementer', 'reviewer', 'qa'];
export const START_MODES: StartMode[] = ['autonomous', 'human_gated'];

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
};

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
    const allowedKinds =
      existing.modelProfile?.allowedKinds ?? (['implement', 'research'] as AgentModelProfile['allowedKinds']);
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
  alwaysOnRulePath: string;
  cycleCap: string;
  defaultStartMode: StartMode;
};

export function emptyFactoryWorkspaceForm(): FactoryWorkspaceForm {
  return {
    skillPackId: '',
    skillPinSha: '',
    implementerSkillIds: '',
    reviewerSkillIds: '',
    qaSkillIds: '',
    alwaysOnRulePath: '',
    cycleCap: '5',
    defaultStartMode: 'autonomous',
  };
}

export function factoryWorkspaceFormFromProfile(
  profile: ProjectFactoryProfile,
  packs: readonly { id: number; pinSha: string }[] = [],
): FactoryWorkspaceForm {
  const pack =
    profile.skillPackId == null ? undefined : packs.find((row) => row.id === profile.skillPackId);
  return {
    skillPackId: profile.skillPackId == null ? '' : String(profile.skillPackId),
    // A profile pin that lags the shared pack must not be offered as a
    // saveable value — adopt the pack pin so a no-op save cannot revert it.
    skillPinSha: pack !== undefined ? pack.pinSha : (profile.skillPinSha ?? ''),
    implementerSkillIds: joinCommaList(profile.roleSkillIds.implementer),
    reviewerSkillIds: joinCommaList(profile.roleSkillIds.reviewer),
    qaSkillIds: joinCommaList(profile.roleSkillIds.qa),
    alwaysOnRulePath: profile.alwaysOnRulePath ?? '',
    cycleCap: String(profile.cycleCap),
    defaultStartMode: profile.defaultStartMode,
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
    },
    defaultStartMode: form.defaultStartMode,
    cycleCap,
    alwaysOnRulePath: form.alwaysOnRulePath.trim() === '' ? null : form.alwaysOnRulePath.trim(),
  };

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
