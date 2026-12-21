import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  CreateProjectRequest,
  ExecutionMode,
  OnPrMerged,
  ProjectFactoryProfile,
  ProjectGuidanceResponse,
  ProjectResponse,
  RepositoryResponse,
  SkillPack,
  UpdateProjectRequest,
  WorkAgentResponse,
} from '../../shared/contracts.js';

function executionModeLabel(mode: ExecutionMode): string {
  return mode === 'paused' ? 'Paused' : 'Managed';
}
import { api, ApiError } from '../api/client.js';
import Markdown from '../components/Markdown.js';
import MarkdownEditor from '../components/MarkdownEditor.js';
import Slip from '../components/Slip.js';
import {
  FACTORY_ROLES,
  START_MODES,
  buildFactoryProfilePayload,
  buildRegisterSkillPackPayload,
  emptyFactoryWorkspaceForm,
  factoryWorkspaceFormFromProfile,
  isFactoryWorkspaceSaveBlocked,
  isMissingFactoryProfile,
  type FactoryWorkspaceForm,
} from '../lib/factorySettings.js';
import { defaultRepositoriesLabel, projectPath, replaceById } from '../lib/recordPages.js';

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

const ON_PR_MERGED_OPTIONS: { value: OnPrMerged; label: string }[] = [
  { value: 'none', label: 'Do nothing' },
  { value: 'review', label: 'Move to review' },
  { value: 'done', label: 'Mark done' },
];

function onPrMergedLabel(value: OnPrMerged): string {
  return ON_PR_MERGED_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

interface ProjectFormProps {
  project: ProjectResponse | null;
  repositories: RepositoryResponse[];
  repositoriesError: string | null;
  onSave: (payload: CreateProjectRequest | UpdateProjectRequest) => Promise<void>;
  onCancel: () => void;
  onBusyChange: (busy: boolean) => void;
}

function ProjectForm({
  project,
  repositories,
  repositoriesError,
  onSave,
  onCancel,
  onBusyChange,
}: ProjectFormProps) {
  const isEdit = project !== null;
  const submitting = useRef(false);
  const [name, setName] = useState(project?.name ?? '');
  const [slug, setSlug] = useState(project?.slug ?? '');
  const [keyPrefix, setKeyPrefix] = useState(project?.keyPrefix ?? '');
  const [descriptionMd, setDescriptionMd] = useState(project?.descriptionMd ?? '');
  const [onPrMerged, setOnPrMerged] = useState<OnPrMerged>(project?.onPrMerged ?? 'review');
  const [defaultRepositoryIds, setDefaultRepositoryIds] = useState<number[]>(
    project?.defaultRepositoryIds ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    if (name.trim() === '') {
      setError('Name is required');
      return;
    }
    if (slug.trim() === '') {
      setError('Slug is required');
      return;
    }
    if (!isEdit && !/^[A-Z]{2,5}$/.test(keyPrefix.trim())) {
      setError('Key prefix must be 2-5 uppercase letters');
      return;
    }
    submitting.current = true;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    try {
      if (project === null) {
        await onSave({
          name: name.trim(),
          slug: slug.trim(),
          keyPrefix: keyPrefix.trim(),
          descriptionMd,
          onPrMerged,
          defaultRepositoryIds,
        });
      } else {
        await onSave({
          name: name.trim(),
          slug: slug.trim(),
          descriptionMd,
          onPrMerged,
          defaultRepositoryIds,
        });
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }

  const idPrefix = isEdit ? `project-edit-${project.id}` : 'project-create';

  return (
    <form className="auth-form" onSubmit={onSubmit} noValidate>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}

      <div className="field-row">
        <div className="field">
          <label htmlFor={`${idPrefix}-name`}>Name</label>
          <input
            id={`${idPrefix}-name`}
            type="text"
            value={name}
            autoFocus
            onChange={(event) => setName(event.target.value)}
            required
          />
        </div>

        <div className="field">
          <label htmlFor={`${idPrefix}-slug`}>Slug</label>
          <input
            id={`${idPrefix}-slug`}
            type="text"
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
            required
          />
        </div>
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-key-prefix`}>Key prefix</label>
        <input
          id={`${idPrefix}-key-prefix`}
          type="text"
          className="mono-input"
          value={keyPrefix}
          disabled={isEdit}
          onChange={(event) => setKeyPrefix(event.target.value)}
          required={!isEdit}
          aria-describedby={`${idPrefix}-key-prefix-hint`}
        />
        <span className="field-hint" id={`${idPrefix}-key-prefix-hint`}>
          {isEdit
            ? "Can't be changed — issued keys embed prefix."
            : '2-5 uppercase letters, e.g. TB. Issue keys look like TB-1.'}
        </span>
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-description`}>Description (Markdown)</label>
        <MarkdownEditor
          id={`${idPrefix}-description`}
          rows={4}
          value={descriptionMd}
          onChange={setDescriptionMd}
        />
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-on-pr-merged`}>When a pull request is merged</label>
        <select
          id={`${idPrefix}-on-pr-merged`}
          value={onPrMerged}
          onChange={(event) => setOnPrMerged(event.target.value as OnPrMerged)}
        >
          {ON_PR_MERGED_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <fieldset className="check-fieldset">
        <legend>Default repositories</legend>
        {repositoriesError !== null ? (
          <p className="inline-error" role="alert">
            {repositoriesError}
          </p>
        ) : repositories.length === 0 ? (
          <p className="state-message">No repositories yet — add one on the Repositories page.</p>
        ) : (
          <div className="repo-check-list">
            {repositories.map((repository) => (
              <label
                key={repository.id}
                className="repo-check"
                htmlFor={`${idPrefix}-repo-${repository.id}`}
              >
                <input
                  id={`${idPrefix}-repo-${repository.id}`}
                  type="checkbox"
                  checked={defaultRepositoryIds.includes(repository.id)}
                  onChange={(event) =>
                    setDefaultRepositoryIds((current) =>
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
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? 'Saving…' : isEdit ? 'Save changes' : 'Create project'}
        </button>
        <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * Project guidance (5B): the newest immutable revision, appended by the
 * owner through the work routes. The newest revision is pinned into
 * each new order snapshot at approval; corrections append a revision,
 * never edit one. Guidance supplements — never overrides — the rules
 * checked out in the repository itself.
 */
function ProjectGuidancePanel({ project }: { project: ProjectResponse }) {
  const [guidance, setGuidance] = useState<ProjectGuidanceResponse[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [bodyMd, setBodyMd] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  function openSlip() {
    setBodyMd('');
    setError(null);
    setOpen(true);
  }

  function closeSlip() {
    if (busy) return;
    setOpen(false);
  }

  const load = useCallback(async () => {
    try {
      setGuidance(
        await api<ProjectGuidanceResponse[]>(
          `/api/v1/work/projects/${String(project.id)}/guidance`,
        ),
      );
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onAppend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (bodyMd.trim() === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api<ProjectGuidanceResponse>(
        `/api/v1/work/projects/${String(project.id)}/guidance`,
        jsonInit('POST', { requestId: crypto.randomUUID(), bodyMd: bodyMd.trim() }),
      );
      setOpen(false);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const latest = guidance?.[guidance.length - 1];
  const textareaId = `project-guidance-${project.id}`;

  return (
    <div className="entity-guidance">
      <h3>Project guidance</h3>
      {loadError !== null && (
        <div className="inline-error" role="alert">
          <p>{loadError}</p>
          <button type="button" className="secondary-button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      {latest !== undefined ? (
        <div className="entity-description">
          <Markdown>{latest.bodyMd}</Markdown>
          <p className="field-hint">
            Revision {latest.revision} · approved {new Date(latest.approvedAt).toLocaleString()}
            {(guidance?.length ?? 0) > 1 ? ` · ${guidance?.length} revisions recorded` : ''}. New approvals
            pin this revision; append a new revision to correct it.
          </p>
        </div>
      ) : guidance !== null ? (
        <p className="state-message">No guidance yet — managed runs see only the approved scope.</p>
      ) : loadError === null ? (
        <p className="state-message" aria-busy="true">
          Loading guidance…
        </p>
      ) : null}
      <div className="record-actions">
        <button type="button" className="secondary-button" onClick={openSlip}>
          Append revision
        </button>
      </div>
      {open && (
        <Slip title="Append guidance" busy={busy} onClose={closeSlip}>
          <form className="auth-form" onSubmit={onAppend} noValidate>
            {error !== null && (
              <p className="inline-error" role="alert">
                {error}
              </p>
            )}
            <div className="field">
              <label htmlFor={textareaId}>New guidance revision</label>
              <MarkdownEditor
                id={textareaId}
                rows={4}
                autoFocus
                value={bodyMd}
                onChange={setBodyMd}
                placeholder="Standing project notes every managed run should carry…"
              />
            </div>
            <div className="quick-create-actions">
              <button type="button" className="secondary-button" disabled={busy} onClick={closeSlip}>
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={busy || bodyMd.trim() === ''}>
                {busy ? 'Appending…' : 'Append revision'}
              </button>
            </div>
          </form>
        </Slip>
      )}
    </div>
  );
}

/**
 * Registered strict execution profiles (7A): a read-only reference
 * for the exact profile ids approval can name. Registration and
 * pairing happen under Settings → Managed agents; profiles are
 * immutable once registered, and strict work naming one is never
 * given to a different profile.
 */
function RegisteredProfilesPanel() {
  const [agents, setAgents] = useState<WorkAgentResponse[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setAgents(await api<WorkAgentResponse[]>('/api/v1/work/agents'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const profiled = (agents ?? []).filter((a) => a.modelProfile !== null);

  return (
    <section className="detail-section" aria-labelledby="project-profiles-title">
      <h2 id="project-profiles-title">Registered execution profiles</h2>
      <p className="state-message">
        Exact model profiles registered for managed agents. When approving work you may require
        one of these profiles (inherit, exact, or an allowed list) — work naming a profile waits
        until an agent carrying exactly it is available; it is never substituted. Register or
        change profiles under{' '}
        <Link className="settings-link" to="/settings?subject=agents">
          Settings → Managed agents
        </Link>
        .
      </p>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}{' '}
          <button type="button" className="secondary-button" onClick={() => void load()}>
            Retry
          </button>
        </p>
      )}
      {agents === null && error === null && (
        <p className="state-message" aria-busy="true">
          Loading profiles…
        </p>
      )}
      {agents !== null && profiled.length === 0 && (
        <p className="state-message">
          No agent has registered a model profile yet — managed work without a model policy stays
          with any eligible agent.
        </p>
      )}
      {profiled.length > 0 && (
        <div className="entity-list">
          {profiled.map((agent) => (
            <article key={agent.id} className="entity-card">
              <div className="entity-top">
                <span className="entity-title">{agent.modelProfile!.profileId}</span>
                <span className="chip">
                  {agent.modelProfile!.provider}/{agent.modelProfile!.model}
                </span>
                {agent.modelProfile!.reasoningEffort !== undefined && (
                  <span className="chip">reasoning {agent.modelProfile!.reasoningEffort}</span>
                )}
                <span className="chip">{agent.enabled ? 'enabled' : 'disabled'}</span>
              </div>
              <p className="entity-slug">
                Agent: {agent.displayName} · kinds:{' '}
                {agent.modelProfile!.allowedKinds.join(', ')}
                {agent.modelProfile!.pricingSupported === true
                  ? ' · operator-asserted pricing estimates'
                  : ''}
              </p>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Owner-registered skill packs. The pack select on each managed
 * project's factory workspace needs at least one pack; this form
 * creates them and refreshes the list.
 */
function SkillPacksPanel({
  packs,
  error,
  onChange,
}: {
  packs: SkillPack[];
  error: string | null;
  onChange: () => Promise<void>;
}) {
  const submitting = useRef(false);
  const [name, setName] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [pinSha, setPinSha] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const built = buildRegisterSkillPackPayload({ name, gitUrl, pinSha });
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setFormError(null);
    try {
      await api<SkillPack>('/api/v1/work/skill-packs', jsonInit('POST', built.payload));
      setName('');
      setGitUrl('');
      setPinSha('');
      await onChange();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="detail-section" aria-labelledby="skill-packs-title">
      <h2 id="skill-packs-title">Skill packs</h2>
      <p className="state-message">
        A skill pack is a git URL pinned to a 40-character SHA. Managed projects pick one pack
        and a set of per-role skill ids; changing the pin SHA also updates the pack when you save.
      </p>
      <form className="auth-form" onSubmit={onSubmit} noValidate>
        {formError !== null && (
          <p className="inline-error" role="alert">
            {formError}
          </p>
        )}
        <div className="field-row">
          <div className="field">
            <label htmlFor="skill-pack-name">Name</label>
            <input
              id="skill-pack-name"
              type="text"
              autoComplete="off"
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="skill-pack-git-url">Git URL</label>
            <input
              id="skill-pack-git-url"
              type="text"
              autoComplete="off"
              className="mono-input"
              placeholder="https://… or git@…"
              value={gitUrl}
              disabled={busy}
              onChange={(event) => setGitUrl(event.target.value)}
              required
            />
          </div>
        </div>
        <div className="field">
          <label htmlFor="skill-pack-pin">Pin SHA</label>
          <input
            id="skill-pack-pin"
            type="text"
            autoComplete="off"
            className="mono-input"
            spellCheck={false}
            value={pinSha}
            disabled={busy}
            onChange={(event) => setPinSha(event.target.value)}
            required
            aria-describedby="skill-pack-pin-hint"
          />
          <span className="field-hint" id="skill-pack-pin-hint">
            40 lowercase hex characters.
          </span>
        </div>
        <div className="form-actions">
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? 'Registering…' : 'Register skill pack'}
          </button>
        </div>
      </form>
      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" className="secondary-button" onClick={() => void onChange()}>
            Retry
          </button>
        </div>
      )}
      {error === null && packs.length === 0 && (
        <p className="state-message">No skill packs yet — register one above to use it on a project.</p>
      )}
      {packs.length > 0 && (
        <div className="entity-list">
          {packs.map((pack) => (
            <article key={pack.id} className="entity-card">
              <div className="entity-top">
                <span className="entity-title">{pack.name}</span>
              </div>
              <p className="entity-slug">{pack.gitUrl}</p>
              <p className="field-hint">
                Pin <code>{pack.pinSha}</code>
              </p>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Per-managed-project factory workspace. GET 404 means no profile yet —
 * that is an empty form, not a page error. Other GET failures block save
 * until a successful reload so a blank form cannot overwrite a real
 * profile.
 */
function FactoryWorkspacePanel({
  project,
  packs,
  onPacksChanged,
}: {
  project: ProjectResponse;
  packs: SkillPack[];
  onPacksChanged: () => Promise<void>;
}) {
  const submitting = useRef(false);
  const packsRef = useRef(packs);
  packsRef.current = packs;
  const [form, setForm] = useState<FactoryWorkspaceForm>(emptyFactoryWorkspaceForm);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saveBlocked, setSaveBlocked] = useState(false);
  const [pinChangedInSession, setPinChangedInSession] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const profile = await api<ProjectFactoryProfile>(
        `/api/v1/work/projects/${String(project.id)}/factory-profile`,
      );
      setForm(factoryWorkspaceFormFromProfile(profile, packsRef.current));
      setSaveBlocked(false);
      setPinChangedInSession(false);
      setError(null);
    } catch (err) {
      setSaveBlocked(isFactoryWorkspaceSaveBlocked(err));
      setPinChangedInSession(false);
      if (isMissingFactoryProfile(err)) {
        setForm(emptyFactoryWorkspaceForm());
        setError(null);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setLoading(false);
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (pinChangedInSession) return;
    setForm((current) => {
      if (current.skillPackId === '') return current;
      const pack = packs.find((row) => String(row.id) === current.skillPackId);
      if (pack === undefined || current.skillPinSha === pack.pinSha) return current;
      return { ...current, skillPinSha: pack.pinSha };
    });
  }, [packs, pinChangedInSession]);

  function patch<K extends keyof FactoryWorkspaceForm>(key: K, value: FactoryWorkspaceForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
    if (key === 'skillPinSha') setPinChangedInSession(true);
    setSaved(false);
  }

  function onPackChange(nextId: string) {
    const previous = packs.find((pack) => String(pack.id) === form.skillPackId);
    const next = packs.find((pack) => String(pack.id) === nextId);
    const shouldReplacePin =
      form.skillPinSha === '' ||
      (previous !== undefined && form.skillPinSha === previous.pinSha);
    setForm((current) => ({
      ...current,
      skillPackId: nextId,
      skillPinSha: shouldReplacePin ? (next?.pinSha ?? '') : current.skillPinSha,
    }));
    setPinChangedInSession(!shouldReplacePin && nextId !== '');
    setSaved(false);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || saveBlocked || loading) return;
    const built = buildFactoryProfilePayload(form, packs, { pinChangedInSession });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const savedProfile = await api<ProjectFactoryProfile>(
        `/api/v1/work/projects/${String(project.id)}/factory-profile`,
        jsonInit('PUT', built.payload),
      );
      setForm(factoryWorkspaceFormFromProfile(savedProfile, packs));
      setPinChangedInSession(false);
      setSaved(true);
      if (built.payload.updatePackPin === true) {
        await onPacksChanged();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const fieldsDisabled = busy || loading || saveBlocked;
  const idPrefix = `factory-${String(project.id)}`;
  const roleFields: Array<{
    role: (typeof FACTORY_ROLES)[number] | 'refine' | 'fix';
    key:
      | 'implementerSkillIds'
      | 'reviewerSkillIds'
      | 'qaSkillIds'
      | 'refineSkillIds'
      | 'fixSkillIds';
  }> = [
    { role: 'refine', key: 'refineSkillIds' },
    { role: 'implementer', key: 'implementerSkillIds' },
    { role: 'fix', key: 'fixSkillIds' },
    { role: 'reviewer', key: 'reviewerSkillIds' },
    { role: 'qa', key: 'qaSkillIds' },
  ];

  return (
    <div className="entity-factory">
      <h3>Factory workspace</h3>
      {loading && (
        <p className="state-message" aria-busy="true">
          Loading factory workspace…
        </p>
      )}
      {error !== null && (
        <div className="inline-error" role="alert">
          <p>
            {error}
            {saveBlocked
              ? ' Saving is disabled until the workspace loads successfully.'
              : ''}
          </p>
          {saveBlocked && (
            <button type="button" className="secondary-button" onClick={() => void load()}>
              Retry
            </button>
          )}
        </div>
      )}
      {saved && (
        <p className="success-message" role="status">
          Factory workspace saved.
        </p>
      )}
      <form className="auth-form" onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor={`${idPrefix}-pack`}>Skill pack</label>
          <select
            id={`${idPrefix}-pack`}
            value={form.skillPackId}
            disabled={fieldsDisabled}
            onChange={(event) => onPackChange(event.target.value)}
          >
            <option value="">None</option>
            {packs.map((pack) => (
              <option key={pack.id} value={pack.id}>
                {pack.name}
              </option>
            ))}
          </select>
          {packs.length === 0 && (
            <span className="field-hint">
              Register a skill pack under Advanced factory settings on the{' '}
              <Link to="/projects">Projects page</Link> to select one here.
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-pin`}>Pin SHA</label>
          <input
            id={`${idPrefix}-pin`}
            type="text"
            autoComplete="off"
            className="mono-input"
            spellCheck={false}
            value={form.skillPinSha}
            disabled={fieldsDisabled}
            onChange={(event) => patch('skillPinSha', event.target.value)}
            aria-describedby={`${idPrefix}-pin-hint`}
          />
          <span className="field-hint" id={`${idPrefix}-pin-hint`}>
            Changing this pin updates the pack pin on save.
          </span>
        </div>
        {roleFields.map(({ role, key }) => (
          <div className="field" key={role}>
            <label htmlFor={`${idPrefix}-skills-${role}`}>{role} skill ids</label>
            <input
              id={`${idPrefix}-skills-${role}`}
              type="text"
              autoComplete="off"
              placeholder="comma-separated skill ids"
              value={form[key]}
              disabled={fieldsDisabled}
              onChange={(event) => patch(key, event.target.value)}
            />
          </div>
        ))}
        <div className="field">
          <label htmlFor={`${idPrefix}-always-on`}>Always-on rule path</label>
          <input
            id={`${idPrefix}-always-on`}
            type="text"
            autoComplete="off"
            className="mono-input"
            spellCheck={false}
            placeholder="skills/agent-onboard/agent-autonomy.md"
            value={form.alwaysOnRulePath}
            disabled={fieldsDisabled}
            onChange={(event) => patch('alwaysOnRulePath', event.target.value)}
          />
          <span className="field-hint">
            Optional path inside the pinned pack, copied into every run.
          </span>
        </div>
        <div className="field">
          <label className="toggle-label" htmlFor={`${idPrefix}-independent-review`}>
            <input
              id={`${idPrefix}-independent-review`}
              type="checkbox"
              checked={form.requiresIndependentReview}
              disabled={fieldsDisabled}
              onChange={(event) => patch('requiresIndependentReview', event.target.checked)}
            />
            Require independent review
          </label>
        </div>
        <div className="field">
          <label className="toggle-label" htmlFor={`${idPrefix}-auto-merge`}>
            <input
              id={`${idPrefix}-auto-merge`}
              type="checkbox"
              checked={form.autoMerge}
              disabled={fieldsDisabled}
              onChange={(event) => patch('autoMerge', event.target.checked)}
            />
            Merge approved pull requests automatically
          </label>
          <span className="field-hint">
            Squash-merges once the independent review passed and checks are green.
          </span>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-qa-health-url`}>QA health URL</label>
            <input
              id={`${idPrefix}-qa-health-url`}
              type="url"
              autoComplete="off"
              value={form.qaHealthUrl}
              disabled={fieldsDisabled}
              onChange={(event) => patch('qaHealthUrl', event.target.value)}
            />
            <span className="field-hint">
              GET must return JSON with the running commit, for example
              {' {"commit":"…"}'}. Leave both URLs empty to skip post-deploy QA.
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-qa-app-url`}>QA app URL</label>
            <input
              id={`${idPrefix}-qa-app-url`}
              type="url"
              autoComplete="off"
              value={form.qaAppUrl}
              disabled={fieldsDisabled}
              onChange={(event) => patch('qaAppUrl', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-qa-timeout`}>Deploy timeout (minutes)</label>
            <input
              id={`${idPrefix}-qa-timeout`}
              type="number"
              min={1}
              max={60}
              value={form.qaDeployTimeoutMinutes}
              disabled={fieldsDisabled}
              onChange={(event) => patch('qaDeployTimeoutMinutes', event.target.value)}
            />
          </div>
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-qa-notes`}>QA notes</label>
          <textarea
            id={`${idPrefix}-qa-notes`}
            rows={2}
            value={form.qaNotes}
            disabled={fieldsDisabled}
            onChange={(event) => patch('qaNotes', event.target.value)}
          />
          <span className="field-hint">
            Optional hints for the QA agent. Never put secrets here.
          </span>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-default-profile`}>Default model profile id</label>
            <input
              id={`${idPrefix}-default-profile`}
              type="text"
              autoComplete="off"
              value={form.defaultModelProfileId}
              disabled={fieldsDisabled}
              onChange={(event) => patch('defaultModelProfileId', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-default-provider`}>Default model provider</label>
            <input
              id={`${idPrefix}-default-provider`}
              type="text"
              autoComplete="off"
              value={form.defaultModelProvider}
              disabled={fieldsDisabled}
              onChange={(event) => patch('defaultModelProvider', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-default-model`}>Default exact model</label>
            <input
              id={`${idPrefix}-default-model`}
              type="text"
              autoComplete="off"
              value={form.defaultModel}
              disabled={fieldsDisabled}
              onChange={(event) => patch('defaultModel', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-default-reasoning`}>Default reasoning setting</label>
            <input
              id={`${idPrefix}-default-reasoning`}
              type="text"
              autoComplete="off"
              placeholder="e.g. high"
              value={form.defaultModelReasoningEffort}
              disabled={fieldsDisabled}
              onChange={(event) => patch('defaultModelReasoningEffort', event.target.value)}
            />
          </div>
        </div>
        <p className="field-hint">
          Independent review needs an exact default model policy. Leave the model fields empty
          to keep a non-exact stored policy, or to queue work with no default policy.
        </p>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-refine-profile`}>Refine model profile id</label>
            <input
              id={`${idPrefix}-refine-profile`}
              type="text"
              autoComplete="off"
              value={form.refineModelProfileId}
              disabled={fieldsDisabled}
              onChange={(event) => patch('refineModelProfileId', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-refine-provider`}>Refine model provider</label>
            <input
              id={`${idPrefix}-refine-provider`}
              type="text"
              autoComplete="off"
              value={form.refineModelProvider}
              disabled={fieldsDisabled}
              onChange={(event) => patch('refineModelProvider', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-refine-model`}>Refine exact model</label>
            <input
              id={`${idPrefix}-refine-model`}
              type="text"
              autoComplete="off"
              value={form.refineModel}
              disabled={fieldsDisabled}
              onChange={(event) => patch('refineModel', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-refine-reasoning`}>Refine reasoning setting</label>
            <input
              id={`${idPrefix}-refine-reasoning`}
              type="text"
              autoComplete="off"
              placeholder="e.g. high"
              value={form.refineModelReasoningEffort}
              disabled={fieldsDisabled}
              onChange={(event) => patch('refineModelReasoningEffort', event.target.value)}
            />
          </div>
        </div>
        <p className="field-hint">
          New issues are refined before implementation, using this policy. With no refine policy
          the default policy is used; with neither, issues skip refinement and go straight to
          implementation.
        </p>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-review-profile`}>Review model profile id</label>
            <input
              id={`${idPrefix}-review-profile`}
              type="text"
              autoComplete="off"
              value={form.reviewModelProfileId}
              disabled={fieldsDisabled}
              onChange={(event) => patch('reviewModelProfileId', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-review-provider`}>Review model provider</label>
            <input
              id={`${idPrefix}-review-provider`}
              type="text"
              autoComplete="off"
              value={form.reviewModelProvider}
              disabled={fieldsDisabled}
              onChange={(event) => patch('reviewModelProvider', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-review-model`}>Review exact model</label>
            <input
              id={`${idPrefix}-review-model`}
              type="text"
              autoComplete="off"
              value={form.reviewModel}
              disabled={fieldsDisabled}
              onChange={(event) => patch('reviewModel', event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-review-reasoning`}>Review reasoning setting</label>
            <input
              id={`${idPrefix}-review-reasoning`}
              type="text"
              autoComplete="off"
              placeholder="e.g. high"
              value={form.reviewModelReasoningEffort}
              disabled={fieldsDisabled}
              onChange={(event) => patch('reviewModelReasoningEffort', event.target.value)}
            />
          </div>
        </div>
        <p className="field-hint">
          Independent review orders run under this exact profile, so a different model than the
          implementer can review the work (for example Claude reviewing Grok). With no review
          model the review reuses the implementer's exact profile.
        </p>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-cycle-cap`}>Cycle cap</label>
            <input
              id={`${idPrefix}-cycle-cap`}
              type="number"
              min={1}
              max={20}
              value={form.cycleCap}
              disabled={fieldsDisabled}
              onChange={(event) => patch('cycleCap', event.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-start-mode`}>Default start mode</label>
            <select
              id={`${idPrefix}-start-mode`}
              value={form.defaultStartMode}
              disabled={fieldsDisabled}
              onChange={(event) =>
                patch('defaultStartMode', event.target.value as FactoryWorkspaceForm['defaultStartMode'])
              }
            >
              {START_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {mode === 'autonomous' ? 'Autonomous' : 'Human gated'}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="form-actions">
          <button type="submit" className="primary-button" disabled={fieldsDisabled}>
            {busy ? 'Saving…' : 'Save factory workspace'}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function ProjectsPage() {
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [skillPacks, setSkillPacks] = useState<SkillPack[]>([]);
  const [skillPacksError, setSkillPacksError] = useState<string | null>(null);

  const loadRepositories = useCallback(async () => {
    try {
      setRepositories(await api<RepositoryResponse[]>('/api/v1/repositories'));
      setRepositoriesError(null);
    } catch (err) {
      setRepositoriesError(errorMessage(err));
    }
  }, []);

  const loadSkillPacks = useCallback(async () => {
    try {
      setSkillPacks(await api<SkillPack[]>('/api/v1/work/skill-packs'));
      setSkillPacksError(null);
    } catch (err) {
      setSkillPacksError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<ProjectResponse[]>('/api/v1/projects')
      .then((rows) => {
        if (!cancelled) setProjects(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    void loadRepositories();
    void loadSkillPacks();
    return () => {
      cancelled = true;
    };
  }, [retryNonce, loadRepositories, loadSkillPacks]);

  const refetch = useCallback(async () => {
    try {
      setProjects(await api<ProjectResponse[]>('/api/v1/projects'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
    await loadRepositories();
  }, [loadRepositories]);

  async function createProject(payload: CreateProjectRequest | UpdateProjectRequest) {
    await api<ProjectResponse>('/api/v1/projects', jsonInit('POST', payload));
    await refetch();
    setCreating(false);
  }

  function closeCreate() {
    if (!createBusy) setCreating(false);
  }

  return (
    <main className="page">
      <h1>Projects</h1>
      <div className="list-actions">
        <button type="button" className="secondary-button" onClick={() => setCreating(true)}>
          New project
        </button>
      </div>

      <section className="record-list" aria-labelledby="project-list-title">
        <h2 id="project-list-title" className="sr-only">
          Projects
        </h2>

        {error !== null && (
          <div className="inline-error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setRetryNonce((n) => n + 1)}
            >
              Retry
            </button>
          </div>
        )}

        {loading && projects.length === 0 && error === null && (
          <p className="state-message" aria-busy="true">
            Loading projects…
          </p>
        )}
        {loading && projects.length > 0 && (
          <p className="state-message" aria-busy="true">
            Updating…
          </p>
        )}

        {!loading && error === null && projects.length === 0 && (
          <p className="state-message">No projects yet — create your first one.</p>
        )}

        <div className="entity-list">
          {projects.map((project) => (
            <article key={project.id} className="entity-card">
              <div className="entity-top">
                <Link className="entity-title" to={projectPath(project.slug)}>
                  {project.name}
                </Link>
                <span className="chip key-prefix-chip">{project.keyPrefix}</span>
              </div>
              <p className="entity-slug">/{project.slug}</p>

              <div className="entity-meta">
                <span className="chip">Execution: {executionModeLabel(project.executionMode)}</span>
                <span className="chip">On PR merge: {onPrMergedLabel(project.onPrMerged)}</span>
                <span className="chip">
                  {defaultRepositoriesLabel(project.defaultRepositoryIds, repositories)}
                </span>
              </div>
            </article>
          ))}
        </div>
      </section>

      <details className="factory-advanced">
        <summary>Advanced factory settings</summary>
        <RegisteredProfilesPanel />
        <SkillPacksPanel packs={skillPacks} error={skillPacksError} onChange={loadSkillPacks} />
      </details>

      {creating && (
        <Slip title="New project" busy={createBusy} onClose={closeCreate}>
          <ProjectForm
            project={null}
            repositories={repositories}
            repositoriesError={repositoriesError}
            onSave={createProject}
            onCancel={closeCreate}
            onBusyChange={setCreateBusy}
          />
        </Slip>
      )}
    </main>
  );
}

export function ProjectDetailPage() {
  const { slug = '' } = useParams();
  // Keyed so another record, or a renamed slug, never inherits this one's state.
  return <ProjectRecord key={slug} slug={slug} />;
}

function ProjectRecord({ slug }: { slug: string }) {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const [skillPacks, setSkillPacks] = useState<SkillPack[]>([]);
  const [skillPacksError, setSkillPacksError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setProjects(await api<ProjectResponse[]>('/api/v1/projects'));
      setError(null);
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRepositories = useCallback(async () => {
    try {
      setRepositories(await api<RepositoryResponse[]>('/api/v1/repositories'));
      setRepositoriesError(null);
    } catch (err) {
      setRepositoriesError(errorMessage(err));
    }
  }, []);

  const loadSkillPacks = useCallback(async () => {
    try {
      setSkillPacks(await api<SkillPack[]>('/api/v1/work/skill-packs'));
      setSkillPacksError(null);
    } catch (err) {
      setSkillPacksError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
    void loadRepositories();
    void loadSkillPacks();
  }, [load, loadRepositories, loadSkillPacks]);

  const project = projects.find((row) => row.slug === slug) ?? null;

  if (project === null) {
    return (
      <main className="page">
        <Link className="back-link" to="/projects">
          ← All projects
        </Link>
        {loading ? (
          <p className="state-message" aria-busy="true">
            Loading project…
          </p>
        ) : error !== null ? (
          <div className="inline-error" role="alert">
            <p>{error}</p>
            <button type="button" className="secondary-button" onClick={() => void load()}>
              Retry
            </button>
          </div>
        ) : (
          <p className="state-message" role="alert">
            Project “{slug}” was not found.
          </p>
        )}
      </main>
    );
  }

  async function updateProject(id: number, payload: UpdateProjectRequest) {
    const saved = await api<ProjectResponse>(
      `/api/v1/projects/${String(id)}`,
      jsonInit('PATCH', payload),
    );
    if (saved.slug !== slug) {
      navigate(projectPath(saved.slug), { replace: true });
      return;
    }
    // The write landed: show it even if the reload below fails.
    setProjects((rows) => replaceById(rows, saved));
    await loadRepositories();
    if (!(await load())) {
      setError((message) => `${message ?? ''} The change was saved; retry to reload.`);
    }
    setEditing(false);
  }

  /**
   * Pause / resume: explicit confirmation, then the owner-only work
   * endpoint. Server blockers come back as the error text and the record
   * is refetched — never retried silently.
   */
  async function switchMode(target: ProjectResponse, mode: ExecutionMode) {
    const prompts: Record<string, string> = {
      managed: `Resume work in ${target.keyPrefix}? Eligible backlog issues are queued for agents again.`,
      paused: `Pause work in ${target.keyPrefix}? No new work will be claimed; running attempts are not force-killed — stop, cancel or reconcile them explicitly.`,
    };
    if (!window.confirm(prompts[mode] ?? `Switch ${target.keyPrefix} to ${mode}?`)) return;
    setModeBusy(true);
    setModeError(null);
    try {
      await api<ProjectResponse>(`/api/v1/work/projects/${String(target.id)}/mode`, jsonInit('POST', {
        mode,
        confirm: true,
        requestId: crypto.randomUUID(),
      }));
    } catch (err) {
      setModeError(errorMessage(err));
    }
    await load();
    setModeBusy(false);
  }

  function closeEdit() {
    if (!editBusy) setEditing(false);
  }

  return (
    <main className="page">
      <Link className="back-link" to="/projects">
        ← All projects
      </Link>
      <header className="issue-detail-header">
        <h1>{project.name}</h1>
        <div className="entity-meta">
          <span className="chip key-prefix-chip">{project.keyPrefix}</span>
          <span className="chip">/{project.slug}</span>
          <span className="chip">Execution: {executionModeLabel(project.executionMode)}</span>
          <span className="chip">On PR merge: {onPrMergedLabel(project.onPrMerged)}</span>
          <span className="chip">
            {defaultRepositoriesLabel(project.defaultRepositoryIds, repositories)}
          </span>
        </div>
        <div className="record-actions">
          <button type="button" className="secondary-button" onClick={() => setEditing(true)}>
            Edit
          </button>
          {project.executionMode !== 'paused' && (
            <button
              type="button"
              className="secondary-button"
              disabled={modeBusy}
              onClick={() => void switchMode(project, 'paused')}
            >
              {modeBusy ? 'Pausing…' : 'Pause agent work'}
            </button>
          )}
          {project.executionMode === 'paused' && (
            <button
              type="button"
              className="secondary-button"
              disabled={modeBusy}
              onClick={() => void switchMode(project, 'managed')}
            >
              {modeBusy ? 'Resuming…' : 'Resume agent work'}
            </button>
          )}
        </div>
        <p className="field-hint">
          Pause stops new agent claims. Resume queues eligible backlog issues again.
        </p>
      </header>

      {modeError !== null && (
        <p className="inline-error" role="alert">
          {modeError}
        </p>
      )}
      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" className="secondary-button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      {project.descriptionMd.trim() !== '' && (
        <div className="entity-description">
          <Markdown>{project.descriptionMd}</Markdown>
        </div>
      )}

      <ProjectGuidancePanel project={project} />

      <details className="factory-advanced">
        <summary>Advanced factory settings</summary>
        {skillPacksError !== null && (
          <div className="inline-error" role="alert">
            <p>{skillPacksError}</p>
            <button type="button" className="secondary-button" onClick={() => void loadSkillPacks()}>
              Retry
            </button>
          </div>
        )}
        <FactoryWorkspacePanel
          project={project}
          packs={skillPacks}
          onPacksChanged={loadSkillPacks}
        />
      </details>

      {editing && (
        <Slip title="Edit project" busy={editBusy} onClose={closeEdit}>
          <ProjectForm
            project={project}
            repositories={repositories}
            repositoriesError={repositoriesError}
            onSave={(payload) => updateProject(project.id, payload as UpdateProjectRequest)}
            onCancel={closeEdit}
            onBusyChange={setEditBusy}
          />
        </Slip>
      )}
    </main>
  );
}
