import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  ModelPolicy,
  RepositoryResponse,
  WorkAgentResponse,
  WorkArtifactKind,
  WorkIssueViewResponse,
  WorkOrderKind,
  WorkOrderSnapshot,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
import { registeredReviewProfiles, reviewRequestSelection } from '../lib/reviewRequest.js';
import Markdown from './Markdown.js';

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

function newRequestId(): string {
  return crypto.randomUUID();
}

type ModelPolicyMode = ModelPolicy['mode'] | 'none';

interface SnapshotFormState {
    objective: string;
  description: string;
  /** One criterion per line: `id: text`. */
  criteriaText: string;
  /** One required role per line: `role: kind [: repositoryId]`. */
  rolesText: string;
  repositoryIds: number[];
  requiresHumanReview: boolean;
  requiresIndependentReview: boolean;
  kind: WorkOrderKind;
  // Strict model policy (7A): none | inherit(parent) | exact | allowed(list).
  modelPolicyMode: ModelPolicyMode;
  modelPolicyParent: string;
  modelPolicyProfile: string;
  modelPolicyAllowedText: string;
  // Approver-supplied tuple definition (7A review C1): provider + exact
  // model (together or neither — approval fills from registration), with
  // reasoning and the pricing operator assertion riding along.
  modelPolicyProvider: string;
  modelPolicyModel: string;
  modelPolicyReasoning: string;
  modelPolicyPricing: boolean;
  // Optional cycle limits (7A).
  maxWallTimeMsText: string;
  maxCostMicrosText: string;
  currencyText: string;
  pricingSupported: boolean;
}

function emptyPolicyForm(): Pick<
  SnapshotFormState,
  | 'modelPolicyMode'
  | 'modelPolicyParent'
  | 'modelPolicyProfile'
  | 'modelPolicyAllowedText'
  | 'modelPolicyProvider'
  | 'modelPolicyModel'
  | 'modelPolicyReasoning'
  | 'modelPolicyPricing'
  | 'maxWallTimeMsText'
  | 'maxCostMicrosText'
  | 'currencyText'
  | 'pricingSupported'
> {
  return {
    modelPolicyMode: 'none',
    modelPolicyParent: '',
    modelPolicyProfile: '',
    modelPolicyAllowedText: '',
    modelPolicyProvider: '',
    modelPolicyModel: '',
    modelPolicyReasoning: '',
    modelPolicyPricing: false,
    maxWallTimeMsText: '',
    maxCostMicrosText: '',
    currencyText: '',
    pricingSupported: false,
  };
}

function policyToForm(snapshot: WorkOrderSnapshot): Partial<SnapshotFormState> {
  const policy = snapshot.modelPolicy;
  const limits = snapshot.cycleLimits;
  return {
    modelPolicyMode: policy?.mode ?? 'none',
    modelPolicyParent: policy?.mode === 'inherit' ? policy.parent : '',
    modelPolicyProfile: policy?.mode === 'exact' ? policy.profileId : '',
    modelPolicyAllowedText:
      policy?.mode === 'allowed' ? policy.profileIds.join(', ') : '',
    modelPolicyProvider:
      policy?.mode === 'inherit' || policy?.mode === 'exact' ? (policy.provider ?? '') : '',
    modelPolicyModel:
      policy?.mode === 'inherit' || policy?.mode === 'exact' ? (policy.model ?? '') : '',
    modelPolicyReasoning:
      policy?.mode === 'inherit' || policy?.mode === 'exact'
        ? (policy.reasoningEffort ?? '')
        : '',
    modelPolicyPricing:
      policy?.mode === 'inherit' || policy?.mode === 'exact'
        ? policy.pricingSupported === true
        : false,
    maxWallTimeMsText: limits?.maxWallTimeMs !== undefined ? String(limits.maxWallTimeMs) : '',
    maxCostMicrosText: limits?.maxCostMicros !== undefined ? String(limits.maxCostMicros) : '',
    currencyText: limits?.currency ?? '',
    pricingSupported: limits?.pricingSupported === true,
  };
}

function modelPolicyLabel(policy: ModelPolicy | undefined): string {
  if (policy === undefined) return 'no model policy';
  switch (policy.mode) {
    case 'inherit':
      return `inherit ${policy.parent}`;
    case 'exact':
      return `exact ${policy.profileId}`;
    case 'allowed':
      return `one of ${policy.profileIds.join(', ')}`;
  }
}

function criteriaToText(snapshot: WorkOrderSnapshot): string {
  return snapshot.criteria.map((c) => `${c.id}: ${c.text}`).join('\n');
}

function rolesToText(snapshot: WorkOrderSnapshot): string {
  return snapshot.requiredArtifactRoles
    .map((r) => `${r.role}: ${r.kind}${r.repositoryId !== undefined ? `: ${r.repositoryId}` : ''}`)
    .join('\n');
}

function parseSnapshotForm(form: SnapshotFormState): WorkOrderSnapshot {
  const criteria = form.criteriaText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const idx = line.indexOf(':');
      const id = idx > 0 ? line.slice(0, idx).trim() : '';
      const text = idx > 0 ? line.slice(idx + 1).trim() : '';
      if (id === '' || text === '') {
        throw new Error('Each criterion line must look like "c1: what success means".');
      }
      return { id, text };
    });
  if (criteria.length === 0) {
    throw new Error('At least one criterion is required. Use one "id: text" line per criterion.');
  }
  const requiredArtifactRoles = form.rolesText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const parts = line.split(':').map((p) => p.trim());
      const [role, kind, repoRaw] = parts;
      if (!role || !kind) {
        throw new Error('Each required-role line must look like "patch: pr: 7" or "report: report".');
      }
      const roleObj: WorkOrderSnapshot['requiredArtifactRoles'][number] = {
        role,
        kind: kind as WorkArtifactKind,
      };
      if (repoRaw !== undefined && repoRaw !== '') {
        const repositoryId = Number(repoRaw);
        if (!Number.isInteger(repositoryId) || repositoryId < 1) {
          throw new Error(`Required role "${role}" has an invalid repository id.`);
        }
        roleObj.repositoryId = repositoryId;
      }
      return roleObj;
    });
  if (requiredArtifactRoles.length === 0) {
    throw new Error('At least one required artifact role is required.');
  }
  // Strict model policy (7A): built only when a mode is chosen; the
  // server remains authoritative for child/review forcing rules.
  const tupleFields = {
    provider: form.modelPolicyProvider.trim(),
    model: form.modelPolicyModel.trim(),
  };
  if ((tupleFields.provider === '') !== (tupleFields.model === '')) {
    throw new Error('Tuple provider and exact model must be supplied together (or leave both blank to resolve from registration).');
  }
  const suppliedTuple =
    tupleFields.provider !== ''
      ? {
          provider: tupleFields.provider,
          model: tupleFields.model,
          ...(form.modelPolicyReasoning.trim() !== ''
            ? { reasoningEffort: form.modelPolicyReasoning.trim() }
            : {}),
          pricingSupported: form.modelPolicyPricing,
        }
      : {};
  let modelPolicy: ModelPolicy | undefined;
  if (form.modelPolicyMode === 'inherit') {
    const parent = form.modelPolicyParent.trim();
    if (parent === '') {
      throw new Error('Inherit policy needs the explicit parent (controller) profile id.');
    }
    modelPolicy = { mode: 'inherit', parent, ...suppliedTuple };
  } else if (form.modelPolicyMode === 'exact') {
    const profileId = form.modelPolicyProfile.trim();
    if (profileId === '') {
      throw new Error('Exact policy needs the required profile id.');
    }
    modelPolicy = { mode: 'exact', profileId, ...suppliedTuple };
  } else if (form.modelPolicyMode === 'allowed') {
    const profileIds = form.modelPolicyAllowedText
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    if (profileIds.length === 0) {
      throw new Error('Allowed policy needs at least one profile id (comma-separated).');
    }
    modelPolicy = { mode: 'allowed', profileIds };
  }

  // Optional cycle limits (7A): attempts stay maxAttempts above.
  const hasLimits =
    form.maxWallTimeMsText.trim() !== '' ||
    form.maxCostMicrosText.trim() !== '' ||
    form.pricingSupported;
  let cycleLimits: WorkOrderSnapshot['cycleLimits'];
  if (hasLimits) {
    const currency = form.currencyText.trim().toUpperCase();
    const maxCostMicros =
      form.maxCostMicrosText.trim() === '' ? undefined : Number(form.maxCostMicrosText);
    if (
      maxCostMicros !== undefined &&
      (!Number.isInteger(maxCostMicros) || maxCostMicros < 0)
    ) {
      throw new Error('Cost ceiling must be a non-negative integer (micros).');
    }
    if (maxCostMicros !== undefined && currency === '') {
      throw new Error('A monetary ceiling needs a currency (e.g. USD) — never assumed zero.');
    }
    const maxWallTimeMs =
      form.maxWallTimeMsText.trim() === '' ? undefined : Number(form.maxWallTimeMsText);
    if (
      maxWallTimeMs !== undefined &&
      (!Number.isInteger(maxWallTimeMs) || maxWallTimeMs < 1)
    ) {
      throw new Error('Wall-time limit must be a positive integer (milliseconds).');
    }
    cycleLimits = {
      ...(maxWallTimeMs !== undefined ? { maxWallTimeMs } : {}),
      ...(maxCostMicros !== undefined ? { maxCostMicros, currency } : {}),
      pricingSupported: form.pricingSupported,
    };
  }

  return {
    objective: form.objective.trim(),
    description: form.description,
    criteria,
    allowedRepositoryIds: form.repositoryIds,
    requiredCapabilities: [],
    requiredArtifactRoles,
    requiresHumanReview: form.requiresHumanReview,
    requiresIndependentReview: form.requiresIndependentReview,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...(modelPolicy !== undefined ? { modelPolicy } : {}),
    ...(cycleLimits !== undefined ? { cycleLimits } : {}),
  };
}

interface WorkControlsProps {
  issueId: number;
  /** Called after any successful work mutation so the page can refetch. */
  onChanged?: () => void;
}

/**
 * Owner controls for managed work on one issue (4C): assignment vs
 * approval vs waiting vs delivery are shown as separate facts, the
 * approved scope and required roles are visible before approval, and
 * delivery decisions (accept/revise) act on the exact delivery under
 * review. A 409 conflict refreshes the authoritative view and shows
 * the server's reason — the action is never silently resubmitted.
 */
export default function WorkControls({ issueId, onChanged }: WorkControlsProps) {
  const [view, setView] = useState<WorkIssueViewResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  // Registered exact profiles (7A), shown as the choices approval can name.
  const [agents, setAgents] = useState<WorkAgentResponse[]>([]);

  // Explicit strict profile for an owner-requested review when the
  // source scope carries no exact/inherit policy (Fix D I10).
  const [reviewProfileId, setReviewProfileId] = useState('');
  const [approveForm, setApproveForm] = useState<SnapshotFormState | null>(null);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseForm, setReviseForm] = useState<SnapshotFormState | null>(null);
  const [feedback, setFeedback] = useState('');

  const load = useCallback(async () => {
    try {
      setView(await api<WorkIssueViewResponse>(`/api/v1/work/issues/${String(issueId)}`));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [issueId]);

  useEffect(() => {
    void load();
    api<RepositoryResponse[]>('/api/v1/repositories')
      .then(setRepositories)
      .catch(() => setRepositories([]));
    api<WorkAgentResponse[]>('/api/v1/work/agents')
      .then(setAgents)
      .catch(() => setAgents([]));
  }, [load]);

  useEffect(() => {
    if (view === null || approveForm !== null) return;
    setApproveForm({
      objective: view.issue.title,
      description: view.issue.descriptionMd,
      criteriaText: view.issue.acceptanceCriteriaMd?.trim()
        ? view.issue.acceptanceCriteriaMd
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')
            .map((line, i) => (/^[A-Za-z0-9_-]+:/.test(line) ? line : `c${i + 1}: ${line}`))
            .join('\n')
        : 'c1: Describe the outcome that proves this is done',
      rolesText: 'report: report',
      repositoryIds: [],
      requiresHumanReview: true,
      requiresIndependentReview: false,
      kind: 'research',
      ...emptyPolicyForm(),
    });
  }, [view, approveForm]);

  async function act(fn: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      await load();
      onChanged?.();
      // Accept/stop/retry/revise move the operator overview too: tell
      // the shell (and any mounted inbox/work lists) to refetch counts.
      dispatchInboxChanged();
      return true;
    } catch (err) {
      // Conflict (or any failure): refresh authoritative state and show
      // why. Never silently resubmit the same intent.
      setActionError(errorMessage(err));
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onApprove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view === null || approveForm === null) return;
    let snapshot: WorkOrderSnapshot;
    try {
      snapshot = parseSnapshotForm(approveForm);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Invalid scope.');
      return;
    }
    const ok = await act(() =>
      api(`/api/v1/work/issues/${String(issueId)}/approve`, jsonInit('POST', {
        requestId: newRequestId(),
        expectedScopeVersion: view.issue.scopeVersion,
        kind: approveForm.kind,
        snapshot,
      })),
    );
    if (ok) setApproveForm(null);
  }

  async function onRevise(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view === null || reviseForm === null || view.currentOrder === null) return;
    if (feedback.trim() === '') {
      setActionError('Written feedback is required to revise a delivery.');
      return;
    }
    let snapshot: WorkOrderSnapshot;
    try {
      snapshot = parseSnapshotForm(reviseForm);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Invalid scope.');
      return;
    }
    const ok = await act(() =>
      api(`/api/v1/work/orders/${String(view.currentOrder!.id)}/revise`, jsonInit('POST', {
        requestId: newRequestId(),
        expectedScopeVersion: view.issue.scopeVersion,
        ...(view.delivery ? { expectedDeliveryId: view.delivery.id } : {}),
        feedbackMd: feedback,
        kind: reviseForm.kind,
        snapshot,
      })),
    );
    if (ok) {
      setReviseOpen(false);
      setFeedback('');
      setReviseForm(null);
    }
  }

  function orderAction(action: 'stop' | 'cancel' | 'retry' | 'supersede') {
    if (view === null || view.currentOrder === null) return;
    const orderId = view.currentOrder.id;
    const label = { stop: 'stop', cancel: 'cancel', retry: 'retry', supersede: 'supersede' }[action];
    if (!window.confirm(`Owner: ${label} work order #${String(orderId)} on ${view.issue.key}?`)) return;
    void act(() =>
      api(`/api/v1/work/orders/${String(orderId)}/${action}`, jsonInit('POST', {
        requestId: newRequestId(),
      })),
    );
  }

  function acceptDelivery() {
    if (view === null || view.currentOrder === null || view.delivery === null) return;
    if (
      !window.confirm(
        `Accept delivery #${String(view.delivery.id)} for ${view.issue.key} and mark it done? This cannot be undone by editing the delivery.`,
      )
    ) {
      return;
    }
    void act(() =>
      api(`/api/v1/work/orders/${String(view.currentOrder!.id)}/accept`, jsonInit('POST', {
        requestId: newRequestId(),
        expectedDeliveryId: view.delivery!.id,
      })),
    );
  }

  function requestIndependentReview() {
    if (view === null || view.delivery === null) return;
    // Exact/inherit sources reuse their tuple server-side (send no
    // policy); allowed/none sources need the owner's explicit strict
    // profile choice, or the request is honestly unavailable (I10).
    const selection = reviewRequestSelection({
      sourceModelPolicy: view.currentOrder?.snapshot.modelPolicy,
      profiles: registeredReviewProfiles(agents),
      selectedProfileId: reviewProfileId,
    });
    if (selection.kind === 'unavailable') {
      setActionError(selection.reason);
      return;
    }
    if (
      !window.confirm(
        `Request an independent review of delivery #${String(view.delivery.id)} for ${view.issue.key}? This creates a distinct review issue for a different agent; the verdict never accepts the delivery by itself.`,
      )
    ) {
      return;
    }
    const deliveryId = view.delivery.id;
    void act(() =>
      api(`/api/v1/work/deliveries/${String(deliveryId)}/review-requests`, jsonInit('POST', {
        requestId: newRequestId(),
        ...(selection.kind === 'explicit' ? { modelPolicy: selection.modelPolicy } : {}),
      })),
    );
  }

  function cancelIndependentReview() {
    if (view === null || view.independentReview === null) return;
    if (
      !window.confirm(
        `Cancel the independent review request for ${view.issue.key} (${view.independentReview.reviewKey})? A snapshotted independent-review requirement remains gated until a passing verdict.`,
      )
    ) {
      return;
    }
    const reviewId = view.independentReview.id;
    void act(() =>
      api(`/api/v1/work/review-requests/${String(reviewId)}/cancel`, jsonInit('POST', {
        requestId: newRequestId(),
      })),
    );
  }

  function acknowledgeChildren() {
    if (view === null) return;
    const childIds = view.children.map((c) => c.id);
    const cancelledChildIds = view.children.filter((c) => c.status === 'cancelled').map((c) => c.id);
    const allCancelled = view.children.length > 0 && cancelledChildIds.length === view.children.length;
    if (
      !window.confirm(
        allCancelled
          ? `All children of ${view.issue.key} are cancelled. Acknowledge them by cancelling the parent?`
          : `Acknowledge the terminal children of ${view.issue.key} and complete the parent? Cancelled children are named explicitly in this request.`,
      )
    ) {
      return;
    }
    void act(() =>
      api(`/api/v1/work/issues/${String(issueId)}/acknowledge-children`, jsonInit('POST', {
        requestId: newRequestId(),
        childIds,
        cancelledChildIds,
      })),
    );
  }

  function openRevise() {
    if (view === null || view.currentOrder === null) return;
    const snapshot = view.currentOrder.snapshot;
    setReviseForm({
      objective: snapshot.objective,
      description: snapshot.description,
      criteriaText: criteriaToText(snapshot),
      rolesText: rolesToText(snapshot),
      repositoryIds: [...snapshot.allowedRepositoryIds],
      requiresHumanReview: snapshot.requiresHumanReview,
      requiresIndependentReview: snapshot.requiresIndependentReview ?? false,
      kind: view.currentOrder.kind,
      ...emptyPolicyForm(),
      ...policyToForm(snapshot),
    });
    setReviseOpen(true);
  }

  function renderSnapshotFields(
    form: SnapshotFormState,
    setForm: (next: SnapshotFormState) => void,
    idPrefix: string,
  ) {
    return (
      <>
        <div className="field">
          <label htmlFor={`${idPrefix}-objective`}>Objective</label>
          <textarea
            id={`${idPrefix}-objective`}
            rows={2}
            value={form.objective}
            onChange={(e) => setForm({ ...form, objective: e.target.value })}
            required
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-description`}>Description</label>
          <textarea
            id={`${idPrefix}-description`}
            rows={3}
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-criteria`}>Criteria (one per line: id: text)</label>
          <textarea
            id={`${idPrefix}-criteria`}
            rows={3}
            className="mono-input"
            value={form.criteriaText}
            onChange={(e) => setForm({ ...form, criteriaText: e.target.value })}
            required
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-roles`}>
            Required artifact roles (one per line: role: kind [: repositoryId])
          </label>
          <textarea
            id={`${idPrefix}-roles`}
            rows={3}
            className="mono-input"
            value={form.rolesText}
            onChange={(e) => setForm({ ...form, rolesText: e.target.value })}
            required
          />
          <span className="field-hint">
            Kinds: pr (needs repositoryId), report, commit, test. Repository ids: chose below.
          </span>
        </div>
        <fieldset className="check-fieldset">
          <legend>Allowed repositories</legend>
          {repositories.length === 0 ? (
            <p className="state-message">No repositories registered.</p>
          ) : (
            <div className="repo-check-list">
              {repositories.map((repo) => (
                <label key={repo.id} className="repo-check" htmlFor={`${idPrefix}-repo-${String(repo.id)}`}>
                  <input
                    id={`${idPrefix}-repo-${String(repo.id)}`}
                    type="checkbox"
                    checked={form.repositoryIds.includes(repo.id)}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        repositoryIds: e.target.checked
                          ? [...form.repositoryIds, repo.id]
                          : form.repositoryIds.filter((id) => id !== repo.id),
                      })
                    }
                  />
                  <span>
                    {repo.name} <span className="field-hint">#{String(repo.id)}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-kind`}>Order kind</label>
            <select
              id={`${idPrefix}-kind`}
              value={form.kind}
              onChange={(e) => {
                const kind = e.target.value as WorkOrderKind;
                // Refine orders (7B) require exactly the proposal
                // report role; preselect it so approval cannot
                // accidentally snapshot a different evidence shape.
                setForm(
                  kind === 'refine'
                    ? { ...form, kind, rolesText: 'proposal: report' }
                    : { ...form, kind },
                );
              }}
            >
              <option value="implement">implement</option>
              <option value="research">research</option>
              <option value="refine">refine (read-only proposal)</option>
            </select>
          </div>
          <label className="repo-check work-review-check" htmlFor={`${idPrefix}-review`}>
            <input
              id={`${idPrefix}-review`}
              type="checkbox"
              checked={form.requiresHumanReview}
              onChange={(e) => setForm({ ...form, requiresHumanReview: e.target.checked })}
            />
            <span>Requires human review</span>
          </label>
          <label className="repo-check work-review-check" htmlFor={`${idPrefix}-indep-review`}>
            <input
              id={`${idPrefix}-indep-review`}
              type="checkbox"
              checked={form.requiresIndependentReview}
              onChange={(e) =>
                setForm({ ...form, requiresIndependentReview: e.target.checked })
              }
            />
            <span>Requires independent review before acceptance</span>
          </label>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-model-policy`}>Model policy (strict profile)</label>
            <select
              id={`${idPrefix}-model-policy`}
              value={form.modelPolicyMode}
              onChange={(e) =>
                setForm({ ...form, modelPolicyMode: e.target.value as ModelPolicyMode })
              }
            >
              <option value="none">none — any eligible agent</option>
              <option value="inherit">inherit — controller's own profile</option>
              <option value="exact">exact — one required profile</option>
              <option value="allowed">allowed — owner-selected list</option>
            </select>
            <span className="field-hint">
              A named profile is never substituted when unavailable. Registered:{' '}
              {agents.some((a) => a.modelProfile !== null)
                ? agents
                    .filter((a) => a.modelProfile !== null)
                    .map((a) => a.modelProfile!.profileId)
                    .join(', ')
                : 'none yet'}
              . Child/review work must inherit or name an exact profile (any priority).
            </span>
          </div>
          {form.modelPolicyMode === 'inherit' && (
            <div className="field">
              <label htmlFor={`${idPrefix}-model-parent`}>Parent (controller) profile id</label>
              <input
                id={`${idPrefix}-model-parent`}
                type="text"
                className="mono-input"
                value={form.modelPolicyParent}
                onChange={(e) => setForm({ ...form, modelPolicyParent: e.target.value })}
                required
              />
            </div>
          )}
          {form.modelPolicyMode === 'exact' && (
            <div className="field">
              <label htmlFor={`${idPrefix}-model-profile`}>Required profile id</label>
              <input
                id={`${idPrefix}-model-profile`}
                type="text"
                className="mono-input"
                value={form.modelPolicyProfile}
                onChange={(e) => setForm({ ...form, modelPolicyProfile: e.target.value })}
                required
              />
            </div>
          )}
          {form.modelPolicyMode === 'allowed' && (
            <div className="field">
              <label htmlFor={`${idPrefix}-model-allowed`}>Allowed profile ids (comma-separated)</label>
              <input
                id={`${idPrefix}-model-allowed`}
                type="text"
                className="mono-input"
                value={form.modelPolicyAllowedText}
                onChange={(e) => setForm({ ...form, modelPolicyAllowedText: e.target.value })}
                required
              />
            </div>
          )}
        </div>
        {(form.modelPolicyMode === 'inherit' || form.modelPolicyMode === 'exact') && (
          <div className="field-row">
            <div className="field">
              <label htmlFor={`${idPrefix}-model-provider`}>Tuple provider (with exact model, or blank)</label>
              <input
                id={`${idPrefix}-model-provider`}
                type="text"
                className="mono-input"
                value={form.modelPolicyProvider}
                onChange={(e) => setForm({ ...form, modelPolicyProvider: e.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor={`${idPrefix}-model-version`}>Tuple exact model / version</label>
              <input
                id={`${idPrefix}-model-version`}
                type="text"
                className="mono-input"
                value={form.modelPolicyModel}
                onChange={(e) => setForm({ ...form, modelPolicyModel: e.target.value })}
              />
              <span className="field-hint">
                Supplied together, or both blank to resolve from the registered profile at
                approval. The resolved tuple is stored in the snapshot.
              </span>
            </div>
            <div className="field">
              <label htmlFor={`${idPrefix}-model-reasoning`}>Tuple reasoning (optional)</label>
              <input
                id={`${idPrefix}-model-reasoning`}
                type="text"
                className="mono-input"
                value={form.modelPolicyReasoning}
                onChange={(e) => setForm({ ...form, modelPolicyReasoning: e.target.value })}
              />
            </div>
            <label className="repo-check work-review-check" htmlFor={`${idPrefix}-model-pricing`}>
              <input
                id={`${idPrefix}-model-pricing`}
                type="checkbox"
                checked={form.modelPolicyPricing}
                onChange={(e) => setForm({ ...form, modelPolicyPricing: e.target.checked })}
              />
              <span>Operator assertion: this profile can estimate cost preflight (recorded, not enforced)</span>
            </label>
          </div>
        )}
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${idPrefix}-wall-ms`}>
              Wall-time limit ms (optional cycle limit)
            </label>
            <input
              id={`${idPrefix}-wall-ms`}
              type="number"
              min={1}
              value={form.maxWallTimeMsText}
              onChange={(e) => setForm({ ...form, maxWallTimeMsText: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-cost-micros`}>
              Cost ceiling (micros, optional)
            </label>
            <input
              id={`${idPrefix}-cost-micros`}
              type="number"
              min={0}
              value={form.maxCostMicrosText}
              onChange={(e) => setForm({ ...form, maxCostMicrosText: e.target.value })}
            />
            <span className="field-hint">
              Recorded only — the server does not estimate costs or enforce this ceiling.
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-currency`}>Ceiling currency (e.g. USD)</label>
            <input
              id={`${idPrefix}-currency`}
              type="text"
              className="mono-input"
              value={form.currencyText}
              onChange={(e) => setForm({ ...form, currencyText: e.target.value })}
            />
          </div>
          <label className="repo-check work-review-check" htmlFor={`${idPrefix}-pricing`}>
            <input
              id={`${idPrefix}-pricing`}
              type="checkbox"
              checked={form.pricingSupported}
              onChange={(e) => setForm({ ...form, pricingSupported: e.target.checked })}
            />
            <span>Operator assertion: this profile definition can estimate cost preflight (ceiling recorded, not enforced)</span>
          </label>
        </div>
      </>
    );
  }

  if (loadError !== null && view === null) {
    return (
      <section className="detail-section" aria-labelledby="work-controls-title">
        <h2 id="work-controls-title">Managed work</h2>
        <p className="inline-error" role="alert">
          {loadError}{' '}
          <button type="button" className="secondary-button" onClick={() => void load()}>
            Retry
          </button>
        </p>
      </section>
    );
  }

  if (view === null) {
    return (
      <section className="detail-section" aria-labelledby="work-controls-title">
        <h2 id="work-controls-title">Managed work</h2>
        <p className="state-message" aria-busy="true">
          Loading work state…
        </p>
      </section>
    );
  }

  const order = view.currentOrder;
  const actions = new Set(view.availableActions);
  const reviewProfiles = registeredReviewProfiles(agents);
  const reviewSelection = reviewRequestSelection({
    sourceModelPolicy: order?.snapshot.modelPolicy,
    profiles: reviewProfiles,
    selectedProfileId: reviewProfileId,
  });
  const effectiveReviewProfileId =
    reviewProfiles.some((p) => p.profileId === reviewProfileId)
      ? reviewProfileId
      : (reviewProfiles[0]?.profileId ?? '');
  const approvalLabel =
    order === null
      ? view.project.executionMode === 'legacy'
        ? 'legacy project'
        : 'not approved'
      : `${order.state} (#${String(order.id)})`;

  return (
    <section className="detail-section" aria-labelledby="work-controls-title">
      <h2 id="work-controls-title">Managed work</h2>

      <div className="chip-row work-chip-row" aria-label="Work facts">
        <span className="chip">Assignment: {view.issue.assigneeKind}</span>
        <span className="chip">Approval: {approvalLabel}</span>
        <span className="chip">
          Project mode: {view.project.executionMode} (PR merge: {view.project.onPrMerged})
        </span>
        <span className="chip">Scope v{String(view.issue.scopeVersion)}</span>
        {view.openQuestion !== null && <span className="chip">Waiting on an answer</span>}
        {order?.state === 'submitted' && <span className="chip">Delivery awaiting review</span>}
        {order?.state === 'held' && order.holdReason !== null && (
          <span className="chip">Hold: {order.holdReason}</span>
        )}
        {view.independentReview !== null && (
          <span className="chip">
            Independent review: {view.independentReview.state}
            {view.independentReview.verdict !== null
              ? ` (${view.independentReview.verdict})`
              : ''}
            {' '}
            ({view.independentReview.reviewKey})
          </span>
        )}
      </div>

      {actionError !== null && (
        <p className="inline-error" role="alert">
          {actionError}
        </p>
      )}

      {view.project.executionMode === 'legacy' && (
        <p className="state-message">
          This is a legacy project: agents claim with the legacy tools and completion is reported, not
          accepted. Managed controls (approval, deliveries, acceptance) activate only when the owner
          switches the project to managed mode on the Projects page.
        </p>
      )}

      {view.openQuestion !== null && (
        <div className="work-subsection">
          <h3>Waiting for a decision</h3>
          <Markdown>{view.openQuestion.questionMd}</Markdown>
        </div>
      )}

      {order !== null && (
        <div className="work-subsection">
          <h3>
            Approved scope — {order.kind} order #{String(order.id)} ({order.state}, scope v
            {String(order.scopeVersion)})
          </h3>
          <Markdown>{order.snapshot.objective}</Markdown>
          {order.snapshot.description.trim() !== '' && (
            <Markdown>{order.snapshot.description}</Markdown>
          )}
          <ul className="work-scope-list">
            {order.snapshot.criteria.map((c) => (
              <li key={c.id}>
                <strong>{c.id}</strong>: {c.text}
              </li>
            ))}
          </ul>
          <p className="state-message">
            Required roles:{' '}
            {order.snapshot.requiredArtifactRoles
              .map((r) => `${r.role} (${r.kind}${r.repositoryId !== undefined ? `, repo #${String(r.repositoryId)}` : ''})`)
              .join('; ')}
            {' · '}
            {order.snapshot.requiresHumanReview ? 'human review required' : 'no human review required'}
            {' · '}
            {order.snapshot.requiresIndependentReview
              ? 'independent review required before acceptance'
              : 'no independent review required'}
            {' · '}
            merge policy at approval: {order.snapshot.onPrMerged ?? view.project.onPrMerged}
            {' · '}
            model policy: {modelPolicyLabel(order.snapshot.modelPolicy)}
            {order.snapshot.cycleLimits !== undefined && (
              <>
                {' · '}
                cycle limits: maxAttempts {String(order.snapshot.maxAttempts)}
                {order.snapshot.cycleLimits.maxWallTimeMs !== undefined && (
                  <>
                    {' · '}
                    wall {String(order.snapshot.cycleLimits.maxWallTimeMs)} ms
                  </>
                )}
                {order.snapshot.cycleLimits.maxCostMicros !== undefined && (
                  <>
                    {' · '}
                    cost ceiling {String(order.snapshot.cycleLimits.maxCostMicros)} micros (
                    {order.snapshot.cycleLimits.currency ?? '—'}, recorded only)
                  </>
                )}
              </>
            )}
          </p>
        </div>
      )}

      {view.lastRun !== null && (
        <p className="state-message">
          Last run: attempt {String(view.lastRun.attempt)} by {view.lastRun.agentDisplayName} —{' '}
          {view.lastRun.state}
          {view.lastRun.expiresAt !== null ? `, lease until ${view.lastRun.expiresAt}` : ''}
          {view.lastRun.requestedModelProfileId !== null &&
            `, requested profile ${view.lastRun.requestedModelProfileId}`}
          {view.lastRun.observedModelProfileId !== null &&
            `, observed profile ${view.lastRun.observedModelProfileId}`}
        </p>
      )}

      {view.delivery !== null && (
        <div className="work-subsection">
          <h3>Delivery under review</h3>
          <Markdown>{view.delivery.summary}</Markdown>
          <ul className="work-check-list">
            {view.delivery.checks.map((check) => (
              <li key={check.criterionId}>
                <span className={`chip work-check work-check--${check.result}`}>
                  {check.criterionId}: {check.result}
                </span>{' '}
                {check.evidence}
              </li>
            ))}
          </ul>
          <ul className="work-scope-list">
            {view.delivery.artifacts.map((artifact) => (
              <li key={artifact.role}>
                <strong>{artifact.role}</strong> ({artifact.kind}): {artifact.value}
                {artifact.headSha !== null && (
                  <>
                    {' '}
                    head <code className="mono-input">{artifact.headSha}</code>
                  </>
                )}
              </li>
            ))}
          </ul>
          {view.acceptBlockedReasons.length > 0 ? (
            <p className="inline-error" role="alert">
              Acceptance is blocked by missing or mismatched evidence ({view.acceptBlockedReasons.join(', ')}).
              Revise with feedback instead of overriding.
            </p>
          ) : (
            <p className="state-message">
              Evidence checks pass for owner acceptance (automatic gates may still be waiting on
              verified merge facts).
            </p>
          )}
        </div>
      )}

      {(view.independentReview !== null ||
        actions.has('request_review') ||
        view.independentReviewManualRequired) && (
        <div className="work-subsection">
          <h3>Independent review</h3>
          {view.independentReview !== null ? (
            <>
              <p className="state-message">
                Review issue {view.independentReview.reviewKey} · state{' '}
                {view.independentReview.state}
                {view.independentReview.verdict !== null &&
                  ` · verdict ${view.independentReview.verdict}`}
                {' · '}
                authorized:{' '}
                {view.independentReview.authorization === 'preapproved'
                  ? 'preapproved in the approved scope'
                  : 'owner requested at submission review'}{' '}
                · revision <code className="mono-input">{view.independentReview.revisionDigest.slice(0, 12)}…</code>
              </p>
              {view.independentReview.summary !== null && (
                <Markdown>{view.independentReview.summary}</Markdown>
              )}
              {view.independentReview.findings.length > 0 && (
                <ul className="work-scope-list">
                  {view.independentReview.findings.map((finding, index) => (
                    <li key={index}>
                      {finding.criterionId !== undefined && (
                        <strong>{finding.criterionId}</strong>
                      )}{' '}
                      {finding.path !== undefined && <code className="mono-input">{finding.path}</code>}{' '}
                      {finding.message}
                    </li>
                  ))}
                </ul>
              )}
              <p className="state-message">
                A verdict is a recorded fact about this exact revision — it never accepts the
                delivery by itself, and acceptance still needs every other gate.
              </p>
            </>
          ) : (
            <p className="state-message">
              No independent review has been requested for this delivery yet.
            </p>
          )}
          {view.independentReviewManualRequired && (
            <p className="inline-error" role="alert">
              Manual review required: the independent-review gate is unmet and no eligible
              independent reviewer (different agent, matching exact profile with the review
              kind) is currently registered. The requirement is never lowered — register a
              matching reviewer or review manually outside the automated path.
            </p>
          )}
          <div className="work-actions">
            {actions.has('request_review') && view.delivery !== null && (
              <>
                {reviewSelection.kind === 'server-derived' && (
                  <p className="field-hint">
                    This delivery&apos;s approved scope already carries a strict profile; the
                    review reuses that exact profile (selected by the server — no choice needed).
                  </p>
                )}
                {reviewSelection.kind === 'explicit' && (
                  <div className="field">
                    <label htmlFor="work-review-profile">Review model profile (strict)</label>
                    <select
                      id="work-review-profile"
                      value={effectiveReviewProfileId}
                      onChange={(e) => setReviewProfileId(e.target.value)}
                    >
                      {reviewProfiles.map((profile) => (
                        <option key={profile.profileId} value={profile.profileId}>
                          {profile.profileId} — {profile.provider}/{profile.model}
                        </option>
                      ))}
                    </select>
                    <span className="field-hint">
                      The source scope has no exact profile to reuse, so the review runs under
                      this explicit strict profile; it is never lowered to an allowed list.
                    </span>
                  </div>
                )}
                {reviewSelection.kind === 'unavailable' && (
                  <p className="inline-error" role="alert">
                    {reviewSelection.reason}
                  </p>
                )}
                <button
                  type="button"
                  className="secondary-button"
                  disabled={busy || reviewSelection.kind === 'unavailable'}
                  onClick={requestIndependentReview}
                >
                  Request independent review
                </button>
              </>
            )}
            {actions.has('cancel_review') && (
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={cancelIndependentReview}
              >
                Cancel review request
              </button>
            )}
          </div>
        </div>
      )}

      {view.children.length > 0 && (
        <div className="work-subsection">
          <h3>
            Sub-issues ({String(view.subIssueCounts.done)} done,{' '}
            {String(view.subIssueCounts.cancelled)} cancelled, {String(view.subIssueCounts.total)} total)
          </h3>
          <ul className="work-scope-list">
            {view.children.map((child) => (
              <li key={child.id}>
                {child.key}: {child.title} [{child.status}]
              </li>
            ))}
          </ul>
          <p className="state-message">
            A managed parent is a planning container: it completes only by explicit owner
            acknowledgment of these exact children, never automatically.
          </p>
        </div>
      )}

      {actions.size > 0 && (
        <div className="work-actions">
          {actions.has('accept') && (
            <button type="button" className="primary-button" disabled={busy} onClick={acceptDelivery}>
              Accept delivery
            </button>
          )}
          {actions.has('revise') && (
            <button type="button" className="secondary-button" disabled={busy} onClick={openRevise}>
              Revise with feedback
            </button>
          )}
          {actions.has('stop') && (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => orderAction('stop')}>
              Stop (hold)
            </button>
          )}
          {actions.has('retry') && (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => orderAction('retry')}>
              Retry held work
            </button>
          )}
          {actions.has('supersede') && (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => orderAction('supersede')}>
              Supersede
            </button>
          )}
          {actions.has('cancel') && (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => orderAction('cancel')}>
              Cancel work
            </button>
          )}
          {actions.has('acknowledge_children') && (
            <button type="button" className="primary-button" disabled={busy} onClick={acknowledgeChildren}>
              {view.children.every((c) => c.status === 'cancelled')
                ? 'Acknowledge children — cancel parent'
                : 'Acknowledge children — complete parent'}
            </button>
          )}
        </div>
      )}

      {actions.has('approve') && approveForm !== null && (
        <form className="auth-form work-form" onSubmit={onApprove} noValidate>
          <h3>Approve managed work</h3>
          <p className="field-hint">
            Approving queues exactly this scope (v{String(view.issue.scopeVersion)}) for an agent.
            Assignment alone never authorizes execution.
          </p>
          {renderSnapshotFields(approveForm, setApproveForm, 'work-approve')}
          <div className="form-actions">
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? 'Approving…' : 'Approve this scope'}
            </button>
          </div>
        </form>
      )}

      {reviseOpen && reviseForm !== null && (
        <form className="auth-form work-form" onSubmit={onRevise} noValidate>
          <h3>Revise delivery</h3>
          <div className="field">
            <label htmlFor="work-revise-feedback">Feedback to the agent (required)</label>
            <textarea
              id="work-revise-feedback"
              rows={3}
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder="What was incomplete, and what must the next attempt prove?"
              required
            />
          </div>
          {renderSnapshotFields(reviseForm, setReviseForm, 'work-revise')}
          <div className="form-actions">
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? 'Revising…' : 'Supersede and approve replacement'}
            </button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setReviseOpen(false)}>
              Keep current delivery
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
