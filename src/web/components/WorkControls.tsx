import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  RepositoryResponse,
  WorkArtifactKind,
  WorkIssueViewResponse,
  WorkOrderKind,
  WorkOrderSnapshot,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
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

interface SnapshotFormState {
  objective: string;
  description: string;
  /** One criterion per line: `id: text`. */
  criteriaText: string;
  /** One required role per line: `role: kind [: repositoryId]`. */
  rolesText: string;
  repositoryIds: number[];
  requiresHumanReview: boolean;
  kind: WorkOrderKind;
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
  return {
    objective: form.objective.trim(),
    description: form.description,
    criteria,
    allowedRepositoryIds: form.repositoryIds,
    requiredCapabilities: [],
    requiredArtifactRoles,
    requiresHumanReview: form.requiresHumanReview,
    maxAttempts: 3,
    initialBaseCommits: [],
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
      kind: 'research',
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
      kind: view.currentOrder.kind,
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
              onChange={(e) => setForm({ ...form, kind: e.target.value as WorkOrderKind })}
            >
              <option value="implement">implement</option>
              <option value="research">research</option>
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
            merge policy at approval: {order.snapshot.onPrMerged ?? view.project.onPrMerged}
          </p>
        </div>
      )}

      {view.lastRun !== null && (
        <p className="state-message">
          Last run: attempt {String(view.lastRun.attempt)} by {view.lastRun.agentDisplayName} —{' '}
          {view.lastRun.state}
          {view.lastRun.expiresAt !== null ? `, lease until ${view.lastRun.expiresAt}` : ''}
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
