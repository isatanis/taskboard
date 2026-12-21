import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type {
  ApiTokenMetadata,
  AutomationAction,
  AutomationConditions,
  AutomationResponse,
  AutomationTrigger,
  ChangePasswordRequest,
  CreateApiTokenResponse,
  GitHubStatusResponse,
  ProjectResponse,
  RepositoryResponse,
  WorkAgentResponse,
  WorkOrderKind,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import MarkdownEditor from '../components/MarkdownEditor.js';
import Slip from '../components/Slip.js';
import { githubInstallationLabel } from '../lib/githubInstallationLabel.js';
import {
  FACTORY_ROLES,
  PROFILE_KINDS,
  agentFactoryFormFromAgent,
  buildUpdateAgentPayload,
  type AgentFactoryForm,
} from '../lib/factorySettings.js';
import {
  SETTINGS_SUBJECTS,
  parseSettingsSubject,
  type SettingsSubject,
} from '../lib/recordPages.js';

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/**
 * Owner edit controls on a registered agent (factory role, model
 * tuple, allowed kinds, capacity). Registration is a separate form;
 * this PATCH does not replace it.
 */
function AgentFactoryEditForm({
  agent,
  onSaved,
  onCancel,
  onBusyChange,
}: {
  agent: WorkAgentResponse;
  onSaved: () => Promise<void>;
  onCancel: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const submitting = useRef(false);
  const [form, setForm] = useState<AgentFactoryForm>(() => agentFactoryFormFromAgent(agent));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function patch<K extends keyof AgentFactoryForm>(key: K, value: AgentFactoryForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const built = buildUpdateAgentPayload(form, { modelProfile: agent.modelProfile });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    submitting.current = true;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    try {
      await api<WorkAgentResponse>(
        `/api/v1/work/agents/${String(agent.id)}`,
        jsonInit('PATCH', built.payload),
      );
      await onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }

  const idPrefix = `agent-edit-${String(agent.id)}`;

  return (
    <form className="auth-form" onSubmit={onSubmit} noValidate>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="field-row">
        <div className="field">
          <label htmlFor={`${idPrefix}-role`}>Factory role</label>
          <select
            id={`${idPrefix}-role`}
            value={form.factoryRole}
            disabled={busy}
            onChange={(event) => patch('factoryRole', event.target.value)}
          >
            <option value="">Unset</option>
            {FACTORY_ROLES.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-capacity`}>Slots (capacity)</label>
          <input
            id={`${idPrefix}-capacity`}
            type="number"
            min={1}
            max={16}
            value={form.capacity}
            disabled={busy}
            onChange={(event) => patch('capacity', event.target.value)}
            required
          />
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor={`${idPrefix}-profile-id`}>Model profile id</label>
          <input
            id={`${idPrefix}-profile-id`}
            type="text"
            autoComplete="off"
            value={form.profileId}
            disabled={busy}
            onChange={(event) => patch('profileId', event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-provider`}>Model provider</label>
          <input
            id={`${idPrefix}-provider`}
            type="text"
            autoComplete="off"
            placeholder="e.g. anthropic"
            value={form.provider}
            disabled={busy}
            onChange={(event) => patch('provider', event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-model`}>Exact model / version</label>
          <input
            id={`${idPrefix}-model`}
            type="text"
            autoComplete="off"
            placeholder="e.g. claude-opus-5-6"
            value={form.model}
            disabled={busy}
            onChange={(event) => patch('model', event.target.value)}
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-reasoning`}>Reasoning effort</label>
        <input
          id={`${idPrefix}-reasoning`}
          type="text"
          autoComplete="off"
          placeholder="e.g. high"
          value={form.reasoningEffort}
          disabled={busy}
          onChange={(event) => patch('reasoningEffort', event.target.value)}
        />
      </div>
      <fieldset className="check-fieldset">
        <legend>Profile allowed task kinds</legend>
        <div className="repo-check-list">
          {PROFILE_KINDS.map((kind) => (
            <label key={kind} className="repo-check" htmlFor={`${idPrefix}-kind-${kind}`}>
              <input
                id={`${idPrefix}-kind-${kind}`}
                type="checkbox"
                checked={form.allowedKinds.includes(kind)}
                disabled={busy}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setForm((current) => ({
                    ...current,
                    allowedKinds: checked
                      ? [...current.allowedKinds, kind]
                      : current.allowedKinds.filter((item) => item !== kind),
                  }));
                }}
              />
              <span>{kind}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="form-actions">
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? 'Saving…' : 'Save agent settings'}
        </button>
        <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

type CopyState = 'idle' | 'copied' | 'unavailable';

const AUTOMATION_STATUSES = [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
] as const;
const AUTOMATION_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
const AUTOMATION_ASSIGNEE_KINDS = ['unassigned', 'user', 'agent'] as const;
const AUTOMATION_TRIGGER_TYPES: Array<{ value: AutomationTrigger['type']; label: string }> = [
  { value: 'issue_created', label: 'Issue created' },
  { value: 'status_changed', label: 'Status changed to…' },
  { value: 'pr_merged', label: 'Pull request merged' },
  { value: 'agent_comment', label: 'Agent comment added' },
  { value: 'agent_claimed', label: 'Issue claimed by an agent' },
  { value: 'run_started', label: 'Agent run started' },
  { value: 'work_submitted', label: 'Agent work submitted' },
  { value: 'question_opened', label: 'Agent question opened' },
];

function automationTriggerLabel(trigger: AutomationTrigger): string {
  switch (trigger.type) {
    case 'issue_created':
      return 'Issue created';
    case 'status_changed':
      return `Status changed to ${trigger.status}`;
    case 'pr_merged':
      return 'Pull request merged';
    case 'agent_comment':
      return 'Agent comment added';
    case 'agent_claimed':
      return 'Issue claimed by an agent';
    case 'run_started':
      return 'Agent run started';
    case 'work_submitted':
      return 'Agent work submitted';
    case 'question_opened':
      return 'Agent question opened';
  }
}

function automationConditionsLabel(
  conditions: AutomationConditions,
  projects: ProjectResponse[],
): string {
  const parts: string[] = [];
  if (conditions.projectId != null) {
    const project = projects.find((p) => p.id === conditions.projectId);
    parts.push(project ? `project ${project.keyPrefix}` : `project #${conditions.projectId}`);
  }
  if (conditions.labelIncludes != null) parts.push(`label includes "${conditions.labelIncludes}"`);
  if (conditions.priority != null) parts.push(`priority is ${conditions.priority}`);
  if (conditions.assigneeKind != null) parts.push(`assignee is ${conditions.assigneeKind}`);
  return parts.length > 0 ? parts.join(' · ') : 'any issue';
}

function automationActionsLabel(actions: AutomationAction[]): string {
  return actions
    .map((action) => {
      switch (action.type) {
        case 'set_status':
          return `set status ${action.status}`;
        case 'set_priority':
          return `set priority ${action.priority}`;
        case 'add_label':
          return `add label "${action.label}"`;
        case 'set_assignee_kind':
          return `set assignee ${action.assigneeKind}`;
        case 'post_comment':
          return 'post comment';
      }
    })
    .join(', ');
}

export default function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const subject = parseSettingsSubject(searchParams.get('subject'));
  const [slip, setSlip] = useState<'token' | 'agent' | 'automation' | null>(null);
  const [editingAgentId, setEditingAgentId] = useState<number | null>(null);
  const [agentEditBusy, setAgentEditBusy] = useState(false);
  const [agentSaved, setAgentSaved] = useState(false);

  const [tokens, setTokens] = useState<ApiTokenMetadata[] | null>(null);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [revealed, setRevealed] = useState<CreateApiTokenResponse | null>(null);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const tokenFieldRef = useRef<HTMLTextAreaElement | null>(null);
  const [revokeArmedId, setRevokeArmedId] = useState<number | null>(null);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const revokingRef = useRef<number | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [githubStatus, setGithubStatus] = useState<GitHubStatusResponse | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);

  const [automations, setAutomations] = useState<AutomationResponse[] | null>(null);
  const [automationsError, setAutomationsError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [editingAutomationId, setEditingAutomationId] = useState<number | null>(null);
  const [automationName, setAutomationName] = useState('');
  const [automationEnabled, setAutomationEnabled] = useState(true);
  const [automationTriggerType, setAutomationTriggerType] =
    useState<AutomationTrigger['type']>('issue_created');
  const [automationTriggerStatus, setAutomationTriggerStatus] = useState<string>('review');
  const [condProjectId, setCondProjectId] = useState('');
  const [condLabel, setCondLabel] = useState('');
  const [condPriority, setCondPriority] = useState('');
  const [condAssigneeKind, setCondAssigneeKind] = useState('');
  const [actStatus, setActStatus] = useState('');
  const [actPriority, setActPriority] = useState('');
  const [actLabel, setActLabel] = useState('');
  const [actAssigneeKind, setActAssigneeKind] = useState('');
  const [actComment, setActComment] = useState('');
  const [automationFormError, setAutomationFormError] = useState<string | null>(null);
  const [automationBusy, setAutomationBusy] = useState(false);
  const automationSubmitting = useRef(false);

  // Managed agents (4C): registered machine profiles paired with an
  // existing API token. Secrets never appear here — only token metadata.
  const [agents, setAgents] = useState<WorkAgentResponse[] | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [agentTokenId, setAgentTokenId] = useState('');
  const [agentDisplayName, setAgentDisplayName] = useState('');
  const [agentKind, setAgentKind] = useState<'runner' | 'interactive'>('runner');
  const [agentCapacity, setAgentCapacity] = useState('1');
  const [agentRunnerLabel, setAgentRunnerLabel] = useState('');
  // Exact model profile for this machine's command mapping (7A).
  const [agentProfileId, setAgentProfileId] = useState('');
  const [agentProfileProvider, setAgentProfileProvider] = useState('');
  const [agentProfileModel, setAgentProfileModel] = useState('');
  const [agentProfileReasoning, setAgentProfileReasoning] = useState('');
  const [agentProfileKinds, setAgentProfileKinds] = useState<WorkOrderKind[]>([
    'implement',
    'research',
    'refine',
  ]);
  const [agentProfilePricing, setAgentProfilePricing] = useState(false);
  const [agentCapabilities, setAgentCapabilities] = useState('');
  const [agentProjectIds, setAgentProjectIds] = useState<number[]>([]);
  const [agentRepositoryIds, setAgentRepositoryIds] = useState<number[]>([]);
  const [agentCreateError, setAgentCreateError] = useState<string | null>(null);
  const [agentCreating, setAgentCreating] = useState(false);
  const agentSubmitting = useRef(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const passwordSubmitting = useRef(false);

  const loadTokens = useCallback(async () => {
    try {
      setTokens(await api<ApiTokenMetadata[]>('/api/v1/settings/api-tokens'));
      setTokensError(null);
    } catch (err) {
      setTokensError(errorMessage(err));
    }
  }, []);

  const loadGithubStatus = useCallback(async () => {
    try {
      setGithubStatus(await api<GitHubStatusResponse>('/api/v1/github/status'));
      setGithubError(null);
    } catch (err) {
      setGithubError(errorMessage(err));
    }
  }, []);

  const loadAutomations = useCallback(async () => {
    try {
      setAutomations(await api<AutomationResponse[]>('/api/v1/automations'));
      setAutomationsError(null);
    } catch (err) {
      setAutomationsError(errorMessage(err));
    }
  }, []);

  const loadProjects = useCallback(async () => {
    try {
      setProjects(await api<ProjectResponse[]>('/api/v1/projects'));
    } catch {
      setProjects([]);
    }
  }, []);

  const loadAgents = useCallback(async () => {
    try {
      setAgents(await api<WorkAgentResponse[]>('/api/v1/work/agents'));
      setAgentsError(null);
    } catch (err) {
      setAgentsError(errorMessage(err));
    }
  }, []);

  const loadRepositories = useCallback(async () => {
    try {
      setRepositories(await api<RepositoryResponse[]>('/api/v1/repositories'));
    } catch {
      setRepositories([]);
    }
  }, []);

  async function onCreateAgent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (agentSubmitting.current) return;
    const tokenId = Number(agentTokenId);
    if (!Number.isInteger(tokenId) || tokenId < 1) {
      setAgentCreateError('Choose an existing unrevoked token to pair with this agent.');
      return;
    }
    const capacity = Number(agentCapacity);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 16) {
      setAgentCreateError('Slots (capacity) must be between 1 and 16.');
      return;
    }
    // A declared profile id is an exact identity (7A): provider, exact
    // model/version, and at least one allowed kind must name the same
    // command mapping — never a partial or alias-only profile.
    const profileId = agentProfileId.trim();
    let modelProfile: unknown;
    if (profileId !== '') {
      if (agentProfileProvider.trim() === '' || agentProfileModel.trim() === '') {
        setAgentCreateError('A model profile needs both the provider and the exact model/version it runs.');
        return;
      }
      if (agentProfileKinds.length === 0) {
        setAgentCreateError('A model profile must allow at least one task kind.');
        return;
      }
      modelProfile = {
        profileId,
        provider: agentProfileProvider.trim(),
        model: agentProfileModel.trim(),
        ...(agentProfileReasoning.trim() !== ''
          ? { reasoningEffort: agentProfileReasoning.trim() }
          : {}),
        allowedKinds: agentProfileKinds,
        pricingSupported: agentProfilePricing,
      };
    }
    agentSubmitting.current = true;
    setAgentCreating(true);
    setAgentCreateError(null);
    try {
      await api<WorkAgentResponse>(
        '/api/v1/work/agents',
        jsonInit('POST', {
          tokenId,
          displayName: agentDisplayName.trim(),
          kind: agentKind,
          capacity,
          allowedProjectIds: agentProjectIds,
          allowedRepositoryIds: agentRepositoryIds,
          capabilityLabels: agentCapabilities
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s !== ''),
          ...(modelProfile !== undefined ? { modelProfile } : {}),
          runnerLabel: agentRunnerLabel.trim() === '' ? null : agentRunnerLabel.trim(),
        }),
      );
      setSlip(null);
      await loadAgents();
    } catch (err) {
      setAgentCreateError(errorMessage(err));
    } finally {
      agentSubmitting.current = false;
      setAgentCreating(false);
    }
  }

  // Slip fields live here, so each opening starts clean and a cancelled
  // edit never carries into the next one.
  function openTokenSlip() {
    setTokenName('');
    setCreateError(null);
    setSlip('token');
  }

  function openAgentSlip() {
    setAgentTokenId('');
    setAgentDisplayName('');
    setAgentKind('runner');
    setAgentCapacity('1');
    setAgentRunnerLabel('');
    setAgentProfileId('');
    setAgentProfileProvider('');
    setAgentProfileModel('');
    setAgentProfileReasoning('');
    setAgentProfileKinds(['implement', 'research', 'refine']);
    setAgentProfilePricing(false);
    setAgentCapabilities('');
    setAgentProjectIds([]);
    setAgentRepositoryIds([]);
    setAgentCreateError(null);
    setAgentSaved(false);
    setSlip('agent');
  }

  function openAutomationSlip() {
    resetAutomationForm();
    setSlip('automation');
  }

  function closeSlip() {
    if (creating || agentCreating || automationBusy) return;
    setSlip(null);
  }

  function closeAgentEdit() {
    if (!agentEditBusy) setEditingAgentId(null);
  }

  function selectSubject(next: SettingsSubject) {
    if (creating || agentCreating || automationBusy || agentEditBusy) return;
    setSearchParams(next === 'tokens' ? {} : { subject: next }, { replace: true });
  }

  // The section also changes through the Settings nav link and browser
  // history, so leaving one is handled here rather than in selectSubject.
  useEffect(() => {
    setSlip(null);
    setEditingAgentId(null);
    setAgentSaved(false);
    setCurrentPassword('');
    setNewPassword('');
    setPasswordError(null);
    setPasswordSuccess(null);
  }, [subject]);

  useEffect(() => {
    void loadTokens();
    void loadGithubStatus();
    void loadAutomations();
    void loadProjects();
    void loadAgents();
    void loadRepositories();
  }, [loadTokens, loadGithubStatus, loadAutomations, loadProjects, loadAgents, loadRepositories]);

  function resetAutomationForm() {
    setEditingAutomationId(null);
    setAutomationName('');
    setAutomationEnabled(true);
    setAutomationTriggerType('issue_created');
    setAutomationTriggerStatus('review');
    setCondProjectId('');
    setCondLabel('');
    setCondPriority('');
    setCondAssigneeKind('');
    setActStatus('');
    setActPriority('');
    setActLabel('');
    setActAssigneeKind('');
    setActComment('');
    setAutomationFormError(null);
  }

  function fillAutomationForm(automation: AutomationResponse) {
    setEditingAutomationId(automation.id);
    setAutomationName(automation.name);
    setAutomationEnabled(automation.enabled);
    setAutomationTriggerType(automation.trigger.type);
    setAutomationTriggerStatus(
      automation.trigger.type === 'status_changed' ? automation.trigger.status : 'review',
    );
    setCondProjectId(
      automation.conditions.projectId != null ? String(automation.conditions.projectId) : '',
    );
    setCondLabel(automation.conditions.labelIncludes ?? '');
    setCondPriority(automation.conditions.priority ?? '');
    setCondAssigneeKind(automation.conditions.assigneeKind ?? '');
    const byType = (type: AutomationAction['type']) =>
      automation.actions.find((a) => a.type === type);
    const setStatus = byType('set_status');
    const setPriority = byType('set_priority');
    const addLabel = byType('add_label');
    const setAssignee = byType('set_assignee_kind');
    const postComment = byType('post_comment');
    setActStatus(setStatus?.type === 'set_status' ? setStatus.status : '');
    setActPriority(setPriority?.type === 'set_priority' ? setPriority.priority : '');
    setActLabel(addLabel?.type === 'add_label' ? addLabel.label : '');
    setActAssigneeKind(setAssignee?.type === 'set_assignee_kind' ? setAssignee.assigneeKind : '');
    setActComment(postComment?.type === 'post_comment' ? postComment.bodyMd : '');
    setAutomationFormError(null);
  }

  async function onSubmitAutomation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (automationSubmitting.current) return;
    const name = automationName.trim();
    if (name === '') {
      setAutomationFormError('Name is required');
      return;
    }
    if (
      automationTriggerType === 'status_changed' &&
      !(AUTOMATION_STATUSES as readonly string[]).includes(automationTriggerStatus)
    ) {
      setAutomationFormError('Choose the status the trigger waits for');
      return;
    }
    const actions: AutomationAction[] = [];
    if (actStatus !== '') {
      actions.push({ type: 'set_status', status: actStatus as (typeof AUTOMATION_STATUSES)[number] });
    }
    if (actPriority !== '') {
      actions.push({ type: 'set_priority', priority: actPriority as (typeof AUTOMATION_PRIORITIES)[number] });
    }
    if (actLabel.trim() !== '') {
      actions.push({ type: 'add_label', label: actLabel.trim() });
    }
    if (actAssigneeKind !== '') {
      actions.push({
        type: 'set_assignee_kind',
        assigneeKind: actAssigneeKind as (typeof AUTOMATION_ASSIGNEE_KINDS)[number],
      });
    }
    if (actComment.trim() !== '') {
      actions.push({ type: 'post_comment', bodyMd: actComment.trim() });
    }
    if (actions.length === 0) {
      setAutomationFormError('Pick at least one action');
      return;
    }
    const trigger: AutomationTrigger =
      automationTriggerType === 'status_changed'
        ? {
            type: 'status_changed',
            status: automationTriggerStatus as (typeof AUTOMATION_STATUSES)[number],
          }
        : { type: automationTriggerType };
    const conditions: AutomationConditions = {
      ...(condProjectId !== ''
        ? { projectId: Number(condProjectId) }
        : {}),
      ...(condLabel.trim() !== '' ? { labelIncludes: condLabel.trim() } : {}),
      ...(condPriority !== ''
        ? { priority: condPriority as (typeof AUTOMATION_PRIORITIES)[number] }
        : {}),
      ...(condAssigneeKind !== ''
        ? { assigneeKind: condAssigneeKind as (typeof AUTOMATION_ASSIGNEE_KINDS)[number] }
        : {}),
    };
    automationSubmitting.current = true;
    setAutomationBusy(true);
    setAutomationFormError(null);
    try {
      if (editingAutomationId !== null) {
        await api(
          `/api/v1/automations/${String(editingAutomationId)}`,
          jsonInit('PATCH', { name, enabled: automationEnabled, trigger, conditions, actions }),
        );
      } else {
        await api('/api/v1/automations', jsonInit('POST', { name, enabled: automationEnabled, trigger, conditions, actions }));
      }
      setSlip(null);
      await loadAutomations();
    } catch (err) {
      setAutomationFormError(errorMessage(err));
    } finally {
      automationSubmitting.current = false;
      setAutomationBusy(false);
    }
  }

  async function toggleAutomation(automation: AutomationResponse, enabled: boolean) {
    try {
      await api(
        `/api/v1/automations/${String(automation.id)}`,
        jsonInit('PATCH', { enabled }),
      );
      await loadAutomations();
    } catch (err) {
      setAutomationsError(errorMessage(err));
    }
  }

  async function deleteAutomation(id: number) {
    try {
      await api(`/api/v1/automations/${String(id)}`, { method: 'DELETE' });
      if (editingAutomationId === id) resetAutomationForm();
      await loadAutomations();
    } catch (err) {
      setAutomationsError(errorMessage(err));
    }
  }

  async function onCreateToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingRef.current) return;
    const name = tokenName.trim();
    if (name === '') {
      setCreateError('Name is required');
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api<CreateApiTokenResponse>(
        '/api/v1/settings/api-tokens',
        jsonInit('POST', { name }),
      );
      setRevealed(created);
      setCopyState('idle');
      setSlip(null);
      await loadTokens();
    } catch (err) {
      setCreateError(errorMessage(err));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  function dismissRevealed() {
    setRevealed(null);
    setCopyState('idle');
  }

  async function copyRevealed() {
    if (revealed === null) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(revealed.token);
      setCopyState('copied');
    } catch {
      tokenFieldRef.current?.focus();
      tokenFieldRef.current?.select();
      setCopyState('unavailable');
    }
  }

  async function revokeToken(id: number) {
    if (revokingRef.current !== null) return;
    revokingRef.current = id;
    setRevokingId(id);
    setRevokeError(null);
    try {
      await api(`/api/v1/settings/api-tokens/${String(id)}`, { method: 'DELETE' });
      setRevokeArmedId(null);
      await loadTokens();
    } catch (err) {
      setRevokeError(errorMessage(err));
    } finally {
      revokingRef.current = null;
      setRevokingId(null);
    }
  }

  async function onChangePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passwordSubmitting.current) return;
    setPasswordSuccess(null);
    if (currentPassword === '') {
      setPasswordError('Current password is required');
      return;
    }
    if (newPassword.length < 12) {
      setPasswordError('Password must be at least 12 characters');
      return;
    }
    passwordSubmitting.current = true;
    setPasswordBusy(true);
    setPasswordError(null);
    try {
      const payload: ChangePasswordRequest = { currentPassword, newPassword };
      await api('/api/v1/auth/change-password', jsonInit('POST', payload));
      setCurrentPassword('');
      setNewPassword('');
      setPasswordSuccess('Password changed successfully.');
    } catch (err) {
      setPasswordError(errorMessage(err));
    } finally {
      passwordSubmitting.current = false;
      setPasswordBusy(false);
    }
  }

  const editingAgent = agents?.find((agent) => agent.id === editingAgentId) ?? null;

  return (
    <main className="page">
      <h1>Settings</h1>

      <nav className="subject-switch" aria-label="Settings sections">
        {SETTINGS_SUBJECTS.map((item) => (
          <button
            key={item.id}
            type="button"
            className="secondary-button"
            aria-current={subject === item.id ? 'page' : undefined}
            onClick={() => selectSubject(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <p className="state-message">
        Per-project automation when a pull request is merged is set per project —{' '}
        <Link className="settings-link" to="/projects">
          manage it on the Projects page
        </Link>
        .
      </p>

      {subject === 'tokens' && (
        <section className="detail-section" aria-labelledby="settings-tokens-title">
          <h2 id="settings-tokens-title">MCP tokens</h2>
          <p className="state-message">
            Tokens let MCP clients (Cursor, Claude Code) act on this board. Create a token, paste it
            into your MCP client config, and keep it secret.
          </p>

          <div className="list-actions">
            <button type="button" className="secondary-button" onClick={openTokenSlip}>
              Create token
            </button>
          </div>
          {slip === 'token' && (
            <Slip title="Create token" busy={creating} onClose={closeSlip}>
              <form className="auth-form" onSubmit={onCreateToken} noValidate>
                {createError !== null && (
                  <p className="inline-error" role="alert">
                    {createError}
                  </p>
                )}
                <div className="field">
                  <label htmlFor="settings-token-name">Token name</label>
                  <input
                    id="settings-token-name"
                    name="token-name"
                    type="text"
                    autoComplete="off"
                    autoFocus
                    placeholder="e.g. Cursor on my laptop"
                    value={tokenName}
                    disabled={creating}
                    onChange={(event) => setTokenName(event.target.value)}
                    required
                  />
                </div>
                <div className="form-actions">
                  <button type="submit" className="primary-button" disabled={creating}>
                    {creating ? 'Creating…' : 'Create token'}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={creating}
                    onClick={closeSlip}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </Slip>
          )}

          {revealed !== null && (
            <div className="token-reveal" role="region" aria-label="New token — copy it now">
              <p className="token-reveal-title">Copy your token now</p>
              <p className="token-warning" id="settings-token-warning">
                This token is shown only once — after you dismiss this panel it cannot be retrieved
                again. Store it in your MCP client config (Cursor <code>mcp.json</code> / Claude
                Code <code>.mcp.json</code>), never commit it to version control, and treat it like a
                password.
              </p>
              <div className="field">
                <label htmlFor="settings-token-value">Token (shown once)</label>
                <textarea
                  id="settings-token-value"
                  className="token-reveal-value"
                  ref={tokenFieldRef}
                  rows={2}
                  readOnly
                  value={revealed.token}
                  aria-describedby="settings-token-warning"
                />
              </div>
              <div className="token-reveal-actions">
                <button type="button" className="primary-button" onClick={copyRevealed}>
                  {copyState === 'copied' ? 'Copied' : 'Copy token'}
                </button>
                <button type="button" className="secondary-button" onClick={dismissRevealed}>
                  Dismiss
                </button>
              </div>
              {copyState === 'copied' && (
                <p className="copy-status" role="status">
                  Copied to clipboard.
                </p>
              )}
              {copyState === 'unavailable' && (
                <p className="copy-status copy-status-error" role="status">
                  Clipboard unavailable — the token above is selected. Press Ctrl+C (Cmd+C on macOS)
                  to copy it manually.
                </p>
              )}
            </div>
          )}

          {revokeError !== null && (
            <p className="inline-error" role="alert">
              {revokeError}
            </p>
          )}

          {tokensError !== null && (
            <div className="inline-error" role="alert">
              <p>{tokensError}</p>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void loadTokens()}
              >
                Retry
              </button>
            </div>
          )}

          {tokens === null && tokensError === null && (
            <p className="state-message" aria-busy="true">
              Loading tokens…
            </p>
          )}

          {tokens !== null && tokens.length === 0 && (
            <p className="state-message">No tokens yet.</p>
          )}

          {tokens !== null && tokens.length > 0 && (
            <div className="token-list">
              {tokens.map((token) => {
                const revoked = token.revokedAt !== null;
                const armed = revokeArmedId === token.id && !revoked;
                const revoking = revokingId === token.id;
                return (
                  <div
                    key={token.id}
                    className={revoked ? 'token-row token-row--revoked' : 'token-row'}
                  >
                    <div className="token-row-top">
                      <span className="entity-title">{token.name}</span>
                      {revoked && <span className="chip">Revoked</span>}
                    </div>
                    <div className="token-meta">
                      <span>
                        Created <time dateTime={token.createdAt}>{formatDate(token.createdAt)}</time>
                      </span>
                      <span>
                        {token.lastUsedAt !== null ? (
                          <>
                            Last used{' '}
                            <time dateTime={token.lastUsedAt}>{formatDate(token.lastUsedAt)}</time>
                          </>
                        ) : (
                          'Last used: Never'
                        )}
                      </span>
                      {token.revokedAt !== null && (
                        <span>
                          Revoked <time dateTime={token.revokedAt}>{formatDate(token.revokedAt)}</time>
                        </span>
                      )}
                    </div>
                    {!revoked && (
                      <div className="token-actions">
                        {armed ? (
                          <div className="revoke-arm">
                            <p className="revoke-arm-text">
                              Revoke this token? MCP clients using it will stop working.
                            </p>
                            <div className="revoke-arm-actions">
                              <button
                                type="button"
                                className="primary-button"
                                disabled={revoking}
                                onClick={() => void revokeToken(token.id)}
                              >
                                {revoking ? 'Revoking…' : 'Revoke token'}
                              </button>
                              <button
                                type="button"
                                className="secondary-button"
                                disabled={revoking}
                                onClick={() => setRevokeArmedId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={revokingId !== null}
                            onClick={() => {
                              setRevokeError(null);
                              setRevokeArmedId(token.id);
                            }}
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {subject === 'agents' && (
        <section className="detail-section" aria-labelledby="settings-agents-title">
          <h2 id="settings-agents-title">Managed agents</h2>
          <p className="state-message">
            A managed agent profile pairs one machine/runner identity with an existing MCP
            token. It may acquire work only in the projects and repositories you allow, up to its
            slot count. Revoked tokens can never be paired, and revoking a token fences its agent
            out of every future claim. The token secret itself is never shown here.
          </p>

          <div className="list-actions">
            <button type="button" className="secondary-button" onClick={openAgentSlip}>
              Register agent
            </button>
          </div>
          {slip === 'agent' && (
            <Slip title="Register agent" busy={agentCreating} onClose={closeSlip}>
              <form className="auth-form" onSubmit={onCreateAgent} noValidate>
                {agentCreateError !== null && (
                  <p className="inline-error" role="alert">
                    {agentCreateError}
                  </p>
                )}
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="settings-agent-token">Paired token</label>
                    <select
                      id="settings-agent-token"
                      value={agentTokenId}
                      autoFocus
                      onChange={(event) => setAgentTokenId(event.target.value)}
                      required
                    >
                      <option value="">Choose a token…</option>
                      {(tokens ?? [])
                        .filter((token) => token.revokedAt === null)
                        .map((token) => (
                          <option key={token.id} value={token.id}>
                            {token.name} (#{String(token.id)})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="settings-agent-name">Machine / profile name</label>
                    <input
                      id="settings-agent-name"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. Laptop runner"
                      value={agentDisplayName}
                      disabled={agentCreating}
                      onChange={(event) => setAgentDisplayName(event.target.value)}
                      required
                    />
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="settings-agent-kind">Kind</label>
                    <select
                      id="settings-agent-kind"
                      value={agentKind}
                      onChange={(event) => setAgentKind(event.target.value as 'runner' | 'interactive')}
                    >
                      <option value="runner">runner</option>
                      <option value="interactive">interactive</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="settings-agent-capacity">Slots (capacity)</label>
                    <input
                      id="settings-agent-capacity"
                      type="number"
                      min={1}
                      max={16}
                      value={agentCapacity}
                      disabled={agentCreating}
                      onChange={(event) => setAgentCapacity(event.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="settings-agent-runner-label">Runner label (optional)</label>
                    <input
                      id="settings-agent-runner-label"
                      type="text"
                      autoComplete="off"
                      value={agentRunnerLabel}
                      disabled={agentCreating}
                      onChange={(event) => setAgentRunnerLabel(event.target.value)}
                    />
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="settings-agent-profile-id">Model profile id (optional, exact)</label>
                    <input
                      id="settings-agent-profile-id"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. profile-A"
                      value={agentProfileId}
                      disabled={agentCreating}
                      onChange={(event) => setAgentProfileId(event.target.value)}
                    />
                    <span className="field-hint">
                      Immutable identity of this machine's command mapping. Strict work naming this
                      profile is never given to a different one.
                    </span>
                  </div>
                  <div className="field">
                    <label htmlFor="settings-agent-profile-provider">Model provider</label>
                    <input
                      id="settings-agent-profile-provider"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. openai"
                      value={agentProfileProvider}
                      disabled={agentCreating}
                      onChange={(event) => setAgentProfileProvider(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="settings-agent-profile-model">Exact model / version</label>
                    <input
                      id="settings-agent-profile-model"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. gpt-5.2-2026-01-01 (never an alias)"
                      value={agentProfileModel}
                      disabled={agentCreating}
                      onChange={(event) => setAgentProfileModel(event.target.value)}
                    />
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="settings-agent-profile-reasoning">Reasoning setting (where supported)</label>
                    <input
                      id="settings-agent-profile-reasoning"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. high"
                      value={agentProfileReasoning}
                      disabled={agentCreating}
                      onChange={(event) => setAgentProfileReasoning(event.target.value)}
                    />
                  </div>
                  <fieldset className="check-fieldset">
                    <legend>Profile allowed task kinds</legend>
                    <div className="repo-check-list">
                      {PROFILE_KINDS.map((kind) => (
                        <label key={kind} className="repo-check" htmlFor={`settings-agent-profile-kind-${kind}`}>
                          <input
                            id={`settings-agent-profile-kind-${kind}`}
                            type="checkbox"
                            checked={agentProfileKinds.includes(kind)}
                            onChange={(event) =>
                              setAgentProfileKinds((current) =>
                                event.target.checked
                                  ? [...current, kind]
                                  : current.filter((k) => k !== kind),
                              )
                            }
                          />
                          <span>{kind}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <label className="toggle-label" htmlFor="settings-agent-profile-pricing">
                    <input
                      id="settings-agent-profile-pricing"
                      type="checkbox"
                      checked={agentProfilePricing}
                      disabled={agentCreating}
                      onChange={(event) => setAgentProfilePricing(event.target.checked)}
                    />
                    Operator assertion: preflight cost estimates available (ceilings recorded, not enforced)
                  </label>
                </div>
                <div className="field">
                  <label htmlFor="settings-agent-capabilities">Capability labels (comma-separated)</label>
                  <input
                    id="settings-agent-capabilities"
                    type="text"
                    autoComplete="off"
                    placeholder="e.g. git, docker"
                    value={agentCapabilities}
                    disabled={agentCreating}
                    onChange={(event) => setAgentCapabilities(event.target.value)}
                  />
                </div>
                <fieldset className="check-fieldset">
                  <legend>Allowed projects</legend>
                  {projects.length === 0 ? (
                    <p className="state-message">No projects yet.</p>
                  ) : (
                    <div className="repo-check-list">
                      {projects.map((project) => (
                        <label key={project.id} className="repo-check" htmlFor={`settings-agent-project-${String(project.id)}`}>
                          <input
                            id={`settings-agent-project-${String(project.id)}`}
                            type="checkbox"
                            checked={agentProjectIds.includes(project.id)}
                            onChange={(event) =>
                              setAgentProjectIds((current) =>
                                event.target.checked
                                  ? [...current, project.id]
                                  : current.filter((id) => id !== project.id),
                              )
                            }
                          />
                          <span>
                            {project.name} <span className="field-hint">({project.keyPrefix})</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>
                <fieldset className="check-fieldset">
                  <legend>Allowed repositories</legend>
                  {repositories.length === 0 ? (
                    <p className="state-message">No repositories yet.</p>
                  ) : (
                    <div className="repo-check-list">
                      {repositories.map((repository) => (
                        <label key={repository.id} className="repo-check" htmlFor={`settings-agent-repo-${String(repository.id)}`}>
                          <input
                            id={`settings-agent-repo-${String(repository.id)}`}
                            type="checkbox"
                            checked={agentRepositoryIds.includes(repository.id)}
                            onChange={(event) =>
                              setAgentRepositoryIds((current) =>
                                event.target.checked
                                  ? [...current, repository.id]
                                  : current.filter((id) => id !== repository.id),
                              )
                            }
                          />
                          <span>{repository.name}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>
                <div className="form-actions">
                  <button type="submit" className="primary-button" disabled={agentCreating}>
                    {agentCreating ? 'Registering…' : 'Register agent'}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={agentCreating}
                    onClick={closeSlip}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </Slip>
          )}
          {agentSaved && (
            <p className="success-message" role="status">
              Agent settings saved.
            </p>
          )}

          {agentsError !== null && (
            <div className="inline-error" role="alert">
              <p>{agentsError}</p>
              <button type="button" className="secondary-button" onClick={() => void loadAgents()}>
                Retry
              </button>
            </div>
          )}
          {agents === null && agentsError === null && (
            <p className="state-message" aria-busy="true">
              Loading agents…
            </p>
          )}
          {agents !== null && agents.length === 0 && (
            <p className="state-message">No managed agents registered yet.</p>
          )}
          {agents !== null && agents.length > 0 && (
            <div className="entity-list">
              {agents.map((agent) => (
                <article key={agent.id} className="entity-card">
                  <div className="entity-top">
                    <span className="entity-title">{agent.displayName}</span>
                    <span className="chip">{agent.kind}</span>
                    <span className="chip">{agent.enabled ? 'enabled' : 'disabled'}</span>
                    {agent.factoryRole !== null && (
                      <span className="chip">{agent.factoryRole}</span>
                    )}
                    <span className="chip">
                      {String(agent.capacity)} slot{agent.capacity === 1 ? '' : 's'}
                    </span>
                  </div>
                  <div className="entity-meta">
                    <span className="chip">
                      Token: {agent.tokenName ?? `#${String(agent.tokenId)}`}
                      {agent.tokenRevoked ? ' (revoked — claims refused)' : ''}
                    </span>
                    {agent.runnerLabel !== null && <span className="chip">{agent.runnerLabel}</span>}
                    {agent.capabilityLabels.map((label) => (
                      <span key={label} className="chip">
                        {label}
                      </span>
                    ))}
                    {agent.modelProfile !== null && (
                      <>
                        <span className="chip">
                          {agent.modelProfile.profileId} · {agent.modelProfile.provider}/
                          {agent.modelProfile.model}
                        </span>
                        {agent.modelProfile.reasoningEffort !== undefined && (
                          <span className="chip">reasoning {agent.modelProfile.reasoningEffort}</span>
                        )}
                        <span className="chip">
                          kinds: {agent.modelProfile.allowedKinds.join(', ')}
                        </span>
                        {agent.modelProfile.pricingSupported === true && (
                          <span className="chip">operator-asserted pricing</span>
                        )}
                      </>
                    )}
                  </div>
                  <p className="entity-slug">
                    Projects:{' '}
                    {agent.allowedProjectIds.length === 0
                      ? 'none'
                      : agent.allowedProjectIds
                          .map((id) => projects.find((p) => p.id === id)?.name ?? `#${String(id)}`)
                          .join(', ')}
                    {' · '}
                    Repositories:{' '}
                    {agent.allowedRepositoryIds.length === 0
                      ? 'none'
                      : agent.allowedRepositoryIds
                          .map((id) => repositories.find((r) => r.id === id)?.name ?? `#${String(id)}`)
                          .join(', ')}
                  </p>
                  <div className="entity-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        setAgentSaved(false);
                        setEditingAgentId(agent.id);
                      }}
                    >
                      Edit factory role and model
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
          {editingAgent !== null && (
            <Slip
              title={`Factory role and model: ${editingAgent.displayName}`}
              busy={agentEditBusy}
              onClose={closeAgentEdit}
            >
              <AgentFactoryEditForm
                agent={editingAgent}
                onCancel={closeAgentEdit}
                onBusyChange={setAgentEditBusy}
                onSaved={async () => {
                  await loadAgents();
                  setEditingAgentId(null);
                  setAgentSaved(true);
                }}
              />
            </Slip>
          )}
        </section>
      )}

      {subject === 'automations' && (
        <section className="detail-section" aria-labelledby="settings-automations-title">
          <h2 id="settings-automations-title">Automations</h2>

          <div>
            <p className="state-message">
              Rules run server-side when an event matches. All enabled matching rules run in
              creation order; when two rules set the same field, the later one wins. Automation
              comments are attributed to <strong>System</strong> and every applied rule is recorded
              in the issue timeline.
            </p>

            <div className="hint-card" role="note">
              <p className="hint-card-title">Suggested presets (examples only — not pre-enabled)</p>
              <p>
                “Agent reports completion → status <code>review</code>” — when an agent comment is
                added, set status to review.
              </p>
              <p>
                “New <code>urgent</code> issue → add label <code>needs-attention</code>” — when an
                issue is created with priority urgent, add the label needs-attention.
              </p>
              <div className="form-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    resetAutomationForm();
                    setAutomationName('Agent reports completion → review');
                    setAutomationTriggerType('agent_comment');
                    setActStatus('review');
                    setSlip('automation');
                  }}
                >
                  Use preset: agent completion → review
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    resetAutomationForm();
                    setAutomationName('New urgent issue → needs-attention');
                    setAutomationTriggerType('issue_created');
                    setCondPriority('urgent');
                    setActLabel('needs-attention');
                    setSlip('automation');
                  }}
                >
                  Use preset: urgent issue → needs-attention
                </button>
              </div>
            </div>

            <div className="list-actions">
              <button type="button" className="secondary-button" onClick={openAutomationSlip}>
                New automation
              </button>
            </div>
            {slip === 'automation' && (
              <Slip
                title={editingAutomationId !== null ? 'Edit automation' : 'New automation'}
                busy={automationBusy}
                onClose={closeSlip}
              >
                <form className="auth-form" onSubmit={onSubmitAutomation} noValidate>
                  {automationFormError !== null && (
                    <p className="inline-error" role="alert">
                      {automationFormError}
                    </p>
                  )}
                  <div className="field">
                    <label htmlFor="automation-name">Rule name</label>
                    <input
                      id="automation-name"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. Flag review work"
                      value={automationName}
                      autoFocus
                      disabled={automationBusy}
                      onChange={(event) => setAutomationName(event.target.value)}
                      required
                    />
                  </div>
                  <label className="toggle-label" htmlFor="automation-enabled">
                    <input
                      id="automation-enabled"
                      type="checkbox"
                      checked={automationEnabled}
                      disabled={automationBusy}
                      onChange={(event) => setAutomationEnabled(event.target.checked)}
                    />
                    Enabled
                  </label>
                  <div className="field">
                    <label htmlFor="automation-trigger">When this happens</label>
                    <select
                      id="automation-trigger"
                      value={automationTriggerType}
                      disabled={automationBusy}
                      onChange={(event) =>
                        setAutomationTriggerType(event.target.value as AutomationTrigger['type'])
                      }
                    >
                      {AUTOMATION_TRIGGER_TYPES.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {automationTriggerType === 'status_changed' && (
                    <div className="field">
                      <label htmlFor="automation-trigger-status">Status changed to</label>
                      <select
                        id="automation-trigger-status"
                        value={automationTriggerStatus}
                        disabled={automationBusy}
                        onChange={(event) => setAutomationTriggerStatus(event.target.value)}
                      >
                        {AUTOMATION_STATUSES.map((status) => (
                          <option key={status} value={status}>
                            {status}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="field">
                    <label htmlFor="automation-cond-project">Only in project (optional)</label>
                    <select
                      id="automation-cond-project"
                      value={condProjectId}
                      disabled={automationBusy}
                      onChange={(event) => setCondProjectId(event.target.value)}
                    >
                      <option value="">Any project</option>
                      {projects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.name} ({project.keyPrefix})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="automation-cond-label">Only when label includes (optional)</label>
                    <input
                      id="automation-cond-label"
                      type="text"
                      autoComplete="off"
                      value={condLabel}
                      disabled={automationBusy}
                      onChange={(event) => setCondLabel(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="automation-cond-priority">Only when priority is (optional)</label>
                    <select
                      id="automation-cond-priority"
                      value={condPriority}
                      disabled={automationBusy}
                      onChange={(event) => setCondPriority(event.target.value)}
                    >
                      <option value="">Any priority</option>
                      {AUTOMATION_PRIORITIES.map((priority) => (
                        <option key={priority} value={priority}>
                          {priority}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="automation-cond-assignee">Only when assignee is (optional)</label>
                    <select
                      id="automation-cond-assignee"
                      value={condAssigneeKind}
                      disabled={automationBusy}
                      onChange={(event) => setCondAssigneeKind(event.target.value)}
                    >
                      <option value="">Any assignee</option>
                      {AUTOMATION_ASSIGNEE_KINDS.map((kind) => (
                        <option key={kind} value={kind}>
                          {kind}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="automation-act-status">Then set status (optional)</label>
                    <select
                      id="automation-act-status"
                      value={actStatus}
                      disabled={automationBusy}
                      onChange={(event) => setActStatus(event.target.value)}
                    >
                      <option value="">No status change</option>
                      {AUTOMATION_STATUSES.map((status) => (
                        <option key={status} value={status}>
                          {status}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="automation-act-priority">Then set priority (optional)</label>
                    <select
                      id="automation-act-priority"
                      value={actPriority}
                      disabled={automationBusy}
                      onChange={(event) => setActPriority(event.target.value)}
                    >
                      <option value="">No priority change</option>
                      {AUTOMATION_PRIORITIES.map((priority) => (
                        <option key={priority} value={priority}>
                          {priority}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="automation-act-label">Then add label — union, keeps others (optional)</label>
                    <input
                      id="automation-act-label"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. needs-review"
                      value={actLabel}
                      disabled={automationBusy}
                      onChange={(event) => setActLabel(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="automation-act-assignee">Then set assignee kind (optional)</label>
                    <select
                      id="automation-act-assignee"
                      value={actAssigneeKind}
                      disabled={automationBusy}
                      onChange={(event) => setActAssigneeKind(event.target.value)}
                    >
                      <option value="">No assignee change</option>
                      {AUTOMATION_ASSIGNEE_KINDS.map((kind) => (
                        <option key={kind} value={kind}>
                          {kind}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="automation-act-comment">Then post this comment as System (optional)</label>
                    <MarkdownEditor
                      id="automation-act-comment"
                      rows={3}
                      value={actComment}
                      disabled={automationBusy}
                      onChange={setActComment}
                    />
                  </div>
                  <div className="form-actions">
                    <button type="submit" className="primary-button" disabled={automationBusy}>
                      {automationBusy
                        ? 'Saving…'
                        : editingAutomationId !== null
                          ? 'Save changes'
                          : 'Create automation'}
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={automationBusy}
                      onClick={closeSlip}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </Slip>
            )}

            {automationsError !== null && (
              <div className="inline-error" role="alert">
                <p>{automationsError}</p>
                <button type="button" className="secondary-button" onClick={() => void loadAutomations()}>
                  Retry
                </button>
              </div>
            )}

            {automations === null && automationsError === null && (
              <p className="state-message" aria-busy="true">
                Loading automations…
              </p>
            )}

            {automations !== null && automations.length === 0 && (
              <p className="state-message">No automations yet.</p>
            )}

            {automations !== null && automations.length > 0 && (
              <div className="token-list">
                {automations.map((automation) => (
                  <div key={automation.id} className="token-row">
                    <div className="token-row-top">
                      <span className="entity-title">{automation.name}</span>
                      {!automation.enabled && <span className="chip">Disabled</span>}
                    </div>
                    <div className="token-meta">
                      <span>When: {automationTriggerLabel(automation.trigger)}</span>
                      <span>If: {automationConditionsLabel(automation.conditions, projects)}</span>
                      <span>Then: {automationActionsLabel(automation.actions)}</span>
                    </div>
                    <div className="token-actions">
                      <label className="toggle-label" htmlFor={`automation-toggle-${String(automation.id)}`}>
                        <input
                          id={`automation-toggle-${String(automation.id)}`}
                          type="checkbox"
                          checked={automation.enabled}
                          onChange={(event) => void toggleAutomation(automation, event.target.checked)}
                        />
                        Enabled
                      </label>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => {
                          fillAutomationForm(automation);
                          setSlip('automation');
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void deleteAutomation(automation.id)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {subject === 'github' && (
        <section className="detail-section" aria-labelledby="settings-github-title">
          <h2 id="settings-github-title">GitHub App</h2>

          {githubError !== null && (
            <div className="inline-error" role="alert">
              <p>{githubError}</p>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void loadGithubStatus()}
              >
                Retry
              </button>
            </div>
          )}

          {githubStatus === null && githubError === null && (
            <p className="state-message" aria-busy="true">
              Loading GitHub status…
            </p>
          )}

          {githubStatus !== null &&
            (githubStatus.configured ? (
              <>
                <p className="github-status-line">
                  <span className="chip github-connected">Connected</span>
                </p>
                {githubStatus.installations.length === 0 ? (
                  <p className="state-message">
                    No GitHub App installations found. Install the GitHub App on an account, then
                    reload this page.
                  </p>
                ) : (
                  <>
                    <p className="state-message">Installed on:</p>
                    <ul className="chip-row">
                      {githubStatus.installations.map((installation) => (
                        <li key={installation.id} className="chip mono-chip">
                          {githubInstallationLabel(installation)}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </>
            ) : (
              <div className="hint-card" role="note">
                <p className="hint-card-title">Not configured</p>
                <p>
                  Set <code>GITHUB_APP_ID</code>, <code>GITHUB_APP_PRIVATE_KEY</code> and{' '}
                  <code>GITHUB_WEBHOOK_SECRET</code> in the server environment, then reload this
                  page. You can still add repositories manually on the Repositories page.
                </p>
              </div>
            ))}
        </section>
      )}

      {subject === 'password' && (
        <section className="detail-section" aria-labelledby="settings-password-title">
          <h2 id="settings-password-title">Change password</h2>

          <form className="auth-form" onSubmit={onChangePassword} noValidate>
            {passwordError !== null && (
              <p className="inline-error" role="alert">
                {passwordError}
              </p>
            )}
            {passwordSuccess !== null && (
              <p className="success-message" role="status">
                {passwordSuccess}
              </p>
            )}

            <div className="field">
              <label htmlFor="settings-current-password">Current password</label>
              <input
                id="settings-current-password"
                name="current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                disabled={passwordBusy}
                onChange={(event) => setCurrentPassword(event.target.value)}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="settings-new-password">New password</label>
              <input
                id="settings-new-password"
                name="new-password"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                disabled={passwordBusy}
                onChange={(event) => setNewPassword(event.target.value)}
                aria-describedby="settings-new-password-hint"
                required
              />
              <span className="field-hint" id="settings-new-password-hint">
                At least 12 characters.
              </span>
            </div>

            <div className="form-actions">
              <button type="submit" className="primary-button" disabled={passwordBusy}>
                {passwordBusy ? 'Changing…' : 'Change password'}
              </button>
            </div>
          </form>
        </section>
      )}
    </main>
  );
}
