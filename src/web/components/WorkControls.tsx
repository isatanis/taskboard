import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type {
  ModelPolicy,
  WorkAgentResponse,
  WorkIssueViewResponse,
  WorkOrderKind,
} from '../../shared/contracts.js';
import { api, errorMessage, jsonInit } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
import { registeredReviewProfiles, reviewRequestSelection } from '../lib/reviewRequest.js';
import {
  acceptBlockedNote,
  holdSentence,
  isEndedOrderState,
  reviewVerdictNote,
  markShippedMessage,
  mergeWaitNote,
  submittedChipLabel,
  WORK_KIND_LABELS,
  WORK_STATE_LABELS,
} from '../lib/workLabels.js';
import { waitingSentence } from '../lib/waitingSentence.js';
import ApprovedPlan from './ApprovedPlan.js';
import Markdown from './Markdown.js';
import MarkdownEditor from './MarkdownEditor.js';

function newRequestId(): string {
  return crypto.randomUUID();
}

function modelPolicyLabel(policy: ModelPolicy | undefined): string {
  if (policy === undefined) return 'any registered agent';
  switch (policy.mode) {
    case 'inherit':
      return `same as ${policy.parent}`;
    case 'exact':
      return policy.profileId;
    case 'allowed':
      return `one of ${policy.profileIds.join(', ')}`;
  }
}

type DeliveryView = NonNullable<WorkIssueViewResponse['delivery']>;

/** Accepted work is finished: fold the long evidence. Every other state stays open. */
export function collapseAcceptedEvidence(orderState: string | null | undefined): boolean {
  return orderState === 'accepted';
}

function checkResultsLabel(count: number): string {
  return `${String(count)} check result${count === 1 ? '' : 's'}`;
}

function DeliveryChecks({ checks }: { checks: DeliveryView['checks'] }) {
  return (
    <ul className="work-check-list">
      {checks.map((check) => (
        <li key={check.criterionId}>
          <span className={`chip work-check work-check--${check.result}`}>
            {check.criterionId}: {check.result}
          </span>
          <Markdown>{check.evidence}</Markdown>
        </li>
      ))}
    </ul>
  );
}

function DeliveryArtifacts({
  artifacts,
  orderKind,
}: {
  artifacts: DeliveryView['artifacts'];
  orderKind: WorkOrderKind | undefined;
}) {
  return (
    <ul className="work-scope-list">
      {artifacts.map((artifact) => (
        <li key={artifact.role}>
          <strong>{artifact.role}</strong> ({artifact.kind}):{' '}
          {orderKind === 'refine' && artifact.role === 'proposal'
            ? 'shown under Suggested rewrite below'
            : artifact.value}
          {artifact.headSha !== null && (
            <>
              {' '}
              head <code className="mono-input">{artifact.headSha}</code>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function DeliveryEvidence({
  delivery,
  heading,
  collapsed,
  orderKind,
  children,
}: {
  delivery: DeliveryView;
  heading: string;
  collapsed: boolean;
  orderKind: WorkOrderKind | undefined;
  children?: ReactNode;
}) {
  const summary = <Markdown>{delivery.summary}</Markdown>;
  const artifacts = <DeliveryArtifacts artifacts={delivery.artifacts} orderKind={orderKind} />;
  if (collapsed) {
    return (
      <>
        <details className="work-subsection work-disclosure">
          <summary>
            <h3>{heading}</h3>
          </summary>
          {summary}
          {artifacts}
          {children}
        </details>
        <details className="work-subsection work-disclosure">
          <summary>
            <h3>Checks</h3>
            <span className="work-evidence-count"> · {checkResultsLabel(delivery.checks.length)}</span>
          </summary>
          <DeliveryChecks checks={delivery.checks} />
        </details>
      </>
    );
  }
  return (
    <div className="work-subsection">
      <h3>{heading}</h3>
      {summary}
      <DeliveryChecks checks={delivery.checks} />
      {artifacts}
      {children}
    </div>
  );
}

export function IndependentReviewSection({
  collapsed,
  verdict,
  children,
}: {
  collapsed: boolean;
  verdict: string | null;
  children: ReactNode;
}) {
  if (collapsed) {
    return (
      <details className="work-subsection work-disclosure">
        <summary>
          <h3>Independent review</h3>
          {verdict !== null && <span className="work-evidence-count"> · verdict {verdict}</span>}
        </summary>
        {children}
      </details>
    );
  }
  return (
    <div className="work-subsection">
      <h3>Independent review</h3>
      {children}
    </div>
  );
}

interface WorkControlsProps {
  issueId: number;
  /** A status change made elsewhere on the page reloads the work view. */
  issueStatus: string;
  /**
   * Changes when the issue page adds or removes a prerequisite or a
   * sub-issue, when the saved assignee changes, or when a review or QA
   * step on this page is acted on. Reloading the view keeps this panel
   * mounted so an open Revise form is not discarded.
   */
  pageRevision: string;
  issueDescription: string;
  /** Called after any successful work mutation so the page can refetch. */
  onChanged?: () => void;
  /** Reports each loaded order/delivery state, so sibling panels can reload. */
  onWorkState?: (state: string) => void;
}

/**
 * Owner controls for managed work on one issue: queued backlog work
 * is taken by an agent without a start click. Delivery decisions
 * (accept/revise) act on the exact delivery under review. A 409
 * conflict refreshes the authoritative view and shows the server's
 * reason — the action is never silently resubmitted.
 */
export default function WorkControls({
  issueId,
  issueStatus,
  pageRevision,
  issueDescription,
  onChanged,
  onWorkState,
}: WorkControlsProps) {
  const [view, setView] = useState<WorkIssueViewResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  // Registered exact profiles (7A), shown as the choices a review request can name.
  const [agents, setAgents] = useState<WorkAgentResponse[]>([]);

  // Explicit strict profile for an owner-requested review when the
  // source scope carries no exact/inherit policy (Fix D I10).
  const [reviewProfileId, setReviewProfileId] = useState('');
  const [reviseOpen, setReviseOpen] = useState(false);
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
    api<WorkAgentResponse[]>('/api/v1/work/agents')
      .then(setAgents)
      .catch(() => setAgents([]));
  }, [load, issueStatus, pageRevision]);

  const workState =
    view === null
      ? null
      : `${String(view.currentOrder?.id)}:${String(view.currentOrder?.state)}:${String(view.delivery?.id)}:${String(view.independentReview?.id)}:${String(view.independentReview?.state)}:${String(view.independentReview?.verdict)}`;
  useEffect(() => {
    if (workState !== null) onWorkState?.(workState);
  }, [workState, onWorkState]);

  async function act(fn: () => Promise<unknown>): Promise<boolean> {
    if (acting.current) return false;
    acting.current = true;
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
      acting.current = false;
      setBusy(false);
    }
  }

  async function onRevise(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view === null || view.currentOrder === null || acting.current) return;
    if (feedback.trim() === '') {
      setActionError('Written feedback is required to revise a delivery.');
      return;
    }
    const ok = await act(() =>
      api(`/api/v1/work/orders/${String(view.currentOrder!.id)}/revise`, jsonInit('POST', {
        requestId: newRequestId(),
        expectedScopeVersion: view.issue.scopeVersion,
        ...(view.delivery ? { expectedDeliveryId: view.delivery.id } : {}),
        feedbackMd: feedback,
      })),
    );
    if (ok) {
      setReviseOpen(false);
      setFeedback('');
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

  function queueForAgent() {
    if (view === null) return;
    void act(() =>
      api(`/api/v1/work/issues/${String(issueId)}/queue`, jsonInit('POST', {
        requestId: newRequestId(),
      })),
    );
  }

  function markShipped() {
    if (view === null) return;
    if (!window.confirm(markShippedMessage(view.issue.key, view.mergedPullRequests))) return;
    void act(() =>
      api(`/api/v1/work/issues/${String(issueId)}/mark-shipped`, jsonInit('POST', {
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
        `Request an independent review of delivery #${String(view.delivery.id)} for ${view.issue.key}? This creates a review step of this issue for a different agent; the verdict never accepts the delivery by itself.`,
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
    setReviseOpen(true);
  }

  if (loadError !== null && view === null) {
    return (
      <section className="detail-section" aria-labelledby="work-controls-title">
        <h2 id="work-controls-title">Agent work</h2>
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
        <h2 id="work-controls-title">Agent work</h2>
        <p className="state-message" aria-busy="true">
          Loading agent work…
        </p>
      </section>
    );
  }

  const order = view.currentOrder;
  const actions = new Set(view.availableActions);
  const submittedChip =
    order?.state === 'submitted'
      ? submittedChipLabel({
          kind: order.kind,
          canAccept: actions.has('accept'),
          acceptBlockedReasons: view.acceptBlockedReasons,
          mergeWaitReason: view.mergeWaitReason,
        })
      : null;
  const holdNote =
    order?.state === 'held' && order.holdReason !== null ? holdSentence(order.holdReason) : null;
  const mergeNote = mergeWaitNote(view.acceptBlockedReasons, view.mergeWaitReason);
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
  const queuedForAgent =
    order !== null &&
    (order.state === 'queued' || order.state === 'retry_wait') &&
    (view.issue.status === 'backlog' || view.issue.status === 'todo');
  const orderEnded = order !== null && isEndedOrderState(order.state);
  const evidenceCollapsed = collapseAcceptedEvidence(order?.state);
  const statusLine = view.markedShipped
    ? 'Marked as shipped by the owner. No delivery was accepted.'
    : order === null
      ? 'No agent work is queued for this issue.'
      : `${WORK_KIND_LABELS[order.kind]} · ${WORK_STATE_LABELS[order.state]}`;

  return (
    <section className="detail-section" aria-labelledby="work-controls-title">
      <h2 id="work-controls-title">Agent work</h2>

      <p className="state-message">{statusLine}</p>
      {holdNote !== null && <p className="work-hold-note">{holdNote}</p>}
      {(view.project.executionMode === 'paused' ||
        view.openQuestion !== null ||
        submittedChip !== null ||
        view.independentReview !== null) && (
        <div className="chip-row work-chip-row" aria-label="Work facts">
          {view.project.executionMode === 'paused' && (
            <span className="chip">Project paused</span>
          )}
          {view.openQuestion !== null && <span className="chip">Waiting on an answer</span>}
          {submittedChip !== null && <span className="chip">{submittedChip}</span>}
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
      )}
      <details className="detail-help">
        <summary>Work details</summary>
        <p className="state-message">
          Assignee: {view.issue.assigneeKind}
          {order !== null
            ? ` · plan #${String(order.id)} · plan version ${String(order.scopeVersion)}`
            : ''}
          {` · pull request merge setting: ${view.project.onPrMerged}`}
        </p>
      </details>

      {actionError !== null && (
        <p className="inline-error" role="alert">
          {actionError}
        </p>
      )}

      {queuedForAgent && (
        <p className="state-message">
          {view.waiting ? waitingSentence(view.waiting) : 'An agent will take this issue.'}
        </p>
      )}

      {view.project.executionMode === 'paused' && order === null && view.queueBlockedReason === null && (
        <p className="state-message">
          This project is paused, so agents will not take new work until you resume it.
        </p>
      )}

      {view.queueBlockedReason !== null && (
        <p className="state-message">{view.queueBlockedReason}</p>
      )}

      {view.openQuestion !== null && (
        <div className="work-subsection">
          <h3>Waiting for a decision</h3>
          <Markdown>{view.openQuestion.questionMd}</Markdown>
        </div>
      )}

      {order !== null && (
        <ApprovedPlan snapshot={order.snapshot} currentDescription={issueDescription}>
          <details className="detail-help">
            <summary>Plan details</summary>
            <p className="state-message">
              Required results:{' '}
              {order.snapshot.requiredArtifactRoles
                .map((r) => `${r.role} (${r.kind}${r.repositoryId !== undefined ? `, repo #${String(r.repositoryId)}` : ''})`)
                .join('; ')}
              {' · '}
              {order.snapshot.requiresHumanReview ? 'you review before it is done' : 'can finish without your review'}
              {' · '}
              {order.snapshot.requiresIndependentReview
                ? 'needs an independent review before acceptance'
                : 'no independent review required'}
              {' · '}
              pull request merge setting: {order.snapshot.onPrMerged ?? view.project.onPrMerged}
              {' · '}
              agent model: {modelPolicyLabel(order.snapshot.modelPolicy)}
              {order.snapshot.cycleLimits !== undefined && (
                <>
                  {' · '}
                  up to {String(order.snapshot.maxAttempts)} attempts
                  {order.snapshot.cycleLimits.maxWallTimeMs !== undefined && (
                    <>
                      {' · '}
                      time limit {String(order.snapshot.cycleLimits.maxWallTimeMs)} ms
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
          </details>
        </ApprovedPlan>
      )}

      {view.lastRun !== null && (
        <p className="state-message">
          Last run: attempt {String(view.lastRun.attempt)} by {view.lastRun.agentDisplayName} —{' '}
          {view.lastRun.state}
          {view.lastRun.state === 'running' && view.lastRun.expiresAt !== null
            ? `, active until ${new Date(view.lastRun.expiresAt).toLocaleString()}`
            : ''}
          {view.lastRun.requestedModelProfileId !== null &&
            `, model ${view.lastRun.requestedModelProfileId}`}
          {view.lastRun.observedModelProfileId !== null &&
            view.lastRun.observedModelProfileId !== view.lastRun.requestedModelProfileId &&
            `, ran as ${view.lastRun.observedModelProfileId}`}
        </p>
      )}

      {view.delivery !== null && (
        <DeliveryEvidence
          delivery={view.delivery}
          heading={orderEnded ? 'Delivery' : 'Delivery under review'}
          collapsed={evidenceCollapsed}
          orderKind={order?.kind}
        >
          {order?.state !== 'submitted' ? null : order.kind === 'refine' ||
            order.kind === 'review' ? (
            <p className="state-message">
              {acceptBlockedNote({ kind: order.kind, acceptBlockedReasons: [], canRevise: false })}
            </p>
          ) : mergeNote !== null ? (
            <p className="state-message">{mergeNote}</p>
          ) : view.acceptBlockedReasons.length > 0 ? (
            <p className="inline-error" role="alert">
              {acceptBlockedNote({
                kind: order.kind,
                acceptBlockedReasons: view.acceptBlockedReasons,
                canRevise: actions.has('revise'),
              })}
            </p>
          ) : order.kind === 'qa' &&
            view.delivery.checks.some((check) => check.result === 'unknown') ? (
            <p className="state-message">
              QA could not observe every criterion. Read its report, check what it names yourself
              if it matters, then accept.
            </p>
          ) : (
            <p className="state-message">
              Evidence checks pass for owner acceptance (automatic gates may still be waiting on
              verified merge facts).
            </p>
          )}
        </DeliveryEvidence>
      )}

      {(view.independentReview !== null ||
        actions.has('request_review') ||
        view.independentReviewManualRequired) && (
        <IndependentReviewSection
          collapsed={evidenceCollapsed}
          verdict={view.independentReview?.verdict ?? null}
        >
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
                      <Markdown>{finding.message}</Markdown>
                    </li>
                  ))}
                </ul>
              )}
              <p className="state-message">
                This verdict is about the delivered revision. It does not accept the delivery by
                itself.
              </p>
            </>
          ) : (
            <p className="state-message">
              No independent review has been requested for this delivery yet.
            </p>
          )}
          {!orderEnded &&
            // The hold sentence above already says this one.
            order?.holdReason !== 'factory_review_inconclusive' &&
            !view.independentReviewManualRequired &&
            view.independentReview !== null &&
            view.independentReview.verdict !== null &&
            view.independentReview.verdict !== 'pass' && (
              <p className="work-hold-note">
                {reviewVerdictNote(view.independentReview.verdict, actions)}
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
        </IndependentReviewSection>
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
            {view.children.some((c) => c.status === 'cancelled')
              ? 'A cancelled sub-issue keeps this parent open until you acknowledge the children.'
              : 'This parent moves to done when every sub-issue is done.'}
          </p>
        </div>
      )}

      {actions.size > 0 && (
        <div className="work-actions">
          {actions.has('queue') && (
            <button type="button" className="primary-button" disabled={busy} onClick={queueForAgent}>
              Queue for an agent
            </button>
          )}
          {actions.has('mark_shipped') && (
            <button type="button" className="secondary-button" disabled={busy} onClick={markShipped}>
              Mark as shipped
            </button>
          )}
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
          {/* Stopping a held order changes nothing. */}
          {actions.has('stop') && order?.state !== 'held' && (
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

      {reviseOpen && (
        <form className="auth-form work-form" onSubmit={onRevise} noValidate>
          <h3>Revise delivery</h3>
          <div className="field">
            <label htmlFor="work-revise-feedback">Feedback to the agent (required)</label>
            <MarkdownEditor
              id="work-revise-feedback"
              rows={3}
              value={feedback}
              onChange={setFeedback}
              placeholder="What was incomplete, and what must the next attempt prove?"
              required
            />
          </div>
          <div className="form-actions">
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? 'Revising…' : 'Send back with feedback'}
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
