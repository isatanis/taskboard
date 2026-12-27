import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { WorkIssueStep, WorkIssueViewResponse } from '../../shared/contracts.js';
import { api, errorMessage, jsonInit } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
import Markdown from './Markdown.js';
import WorkControls from './WorkControls.js';
import { stepNeedsOwner } from '../lib/issueSteps.js';
import { WORK_STATE_LABELS } from '../lib/workLabels.js';

function StepQuestion({
  step,
  onAnswered,
}: {
  step: WorkIssueStep;
  onAnswered: () => void;
}) {
  const question = step.openQuestion;
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (question === null) return null;
  const openQuestion = question;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || answer.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      await api(
        `/api/v1/issues/${String(step.id)}/questions/${String(openQuestion.id)}/answer`,
        jsonInit('POST', { answerMd: answer.trim() }),
      );
      setAnswer('');
      dispatchInboxChanged();
      onAnswered();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="question-card" onSubmit={onSubmit}>
      <Markdown>{question.questionMd}</Markdown>
      {question.options.length > 0 && (
        <div className="question-options" aria-label="Suggested answers">
          {question.options.map((option) => (
            <button
              key={option}
              type="button"
              className="question-option-button"
              onClick={() => setAnswer(option)}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      <label className="field">
        Answer
        <textarea value={answer} onChange={(event) => setAnswer(event.target.value)} />
      </label>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy || answer.trim() === ''}>
        Send answer
      </button>
    </form>
  );
}

export default function IssueSteps({
  issueId,
  issueStatus,
  workState,
  onChanged,
}: {
  issueId: number;
  issueStatus: string;
  workState: string;
  onChanged?: () => void;
}) {
  const [steps, setSteps] = useState<WorkIssueStep[] | null>(null);
  const [canRequestFullQa, setCanRequestFullQa] = useState(false);
  const [requestBusy, setRequestBusy] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const view = await api<WorkIssueViewResponse>(`/api/v1/work/issues/${String(issueId)}`);
      setSteps(view.steps);
      setCanRequestFullQa(view.canRequestFullQa);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [issueId]);

  async function requestFullQa() {
    if (requestBusy) return;
    setRequestBusy(true);
    setRequestError(null);
    try {
      await api(
        `/api/v1/work/issues/${String(issueId)}/full-qa`,
        jsonInit('POST', { requestId: crypto.randomUUID() }),
      );
      await load();
      onChanged?.();
    } catch (err) {
      setRequestError(errorMessage(err));
    } finally {
      setRequestBusy(false);
    }
  }

  useEffect(() => {
    void load();
  }, [load, issueStatus, workState]);

  if (error !== null) {
    return (
      <section className="detail-section" aria-labelledby="issue-steps-title">
        <h2 id="issue-steps-title">Review and QA</h2>
        <p className="inline-error" role="alert">
          {error}
        </p>
      </section>
    );
  }
  if (steps === null || (steps.length === 0 && !canRequestFullQa)) return null;

  return (
    <section className="detail-section" aria-labelledby="issue-steps-title">
      <h2 id="issue-steps-title">Review and QA</h2>
      {canRequestFullQa && (
        <p className="state-message">
          <button type="button" onClick={() => void requestFullQa()} disabled={requestBusy}>
            Run full QA
          </button>
        </p>
      )}
      {requestError !== null && (
        <p className="inline-error" role="alert">
          {requestError}
        </p>
      )}
      <ol className="issue-step-list">
        {(steps ?? []).map((step) => (
          <li key={step.id} className="issue-step">
            <p className="state-message">
              <span className="issue-key">{step.key}</span>
              {' · '}
              {step.kind === 'review_step'
                ? 'Independent review'
                : step.qa?.level === 'deploy_check'
                  ? 'Deploy check'
                  : 'Full QA'}
              {step.orderState !== null ? ` · ${WORK_STATE_LABELS[step.orderState]}` : ''}
              {step.runExpired ? ' · run expired' : ''}
              {step.agentDisplayName !== null ? ` · ${step.agentDisplayName}` : ''}
            </p>
            {step.review !== null && (
              <>
                <p className="state-message">
                  {step.review.state}
                  {step.review.verdict !== null ? ` · verdict ${step.review.verdict}` : ''}
                </p>
                {step.review.summary !== null && <Markdown>{step.review.summary}</Markdown>}
                {step.review.findings.length > 0 && (
                  <ul className="work-scope-list">
                    {step.review.findings.map((finding, index) => (
                      <li key={index}>
                        {finding.criterionId !== undefined && <strong>{finding.criterionId}</strong>}{' '}
                        {finding.path !== undefined && (
                          <code className="mono-input">{finding.path}</code>
                        )}{' '}
                        <Markdown>{finding.message}</Markdown>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {step.qa !== null && (
              <>
                {step.qa.summary !== null && <Markdown>{step.qa.summary}</Markdown>}
                {step.qa.checks.length > 0 && (
                  <ul className="work-scope-list">
                    {step.qa.checks.map((check) => (
                      <li key={check.criterionId}>
                        <strong>{check.criterionId}</strong> · {check.result}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {(step.followups ?? []).length > 0 && (
              <ul className="work-scope-list issue-step-followups">
                {(step.followups ?? []).map((followup, index) => (
                  <li key={`${String(step.id)}-${String(index)}-${followup.outcome}-${String(followup.issueId)}`}>
                    {followup.outcome === 'merged' ? 'Merged into' : 'Created'}{' '}
                    <Link to={`/issues/${followup.key}`}>{followup.key}</Link>
                    {': '}
                    {followup.title}
                  </li>
                ))}
              </ul>
            )}
            {step.holdReason !== null && (
              <p className="work-hold-note">On hold: {step.holdReason}</p>
            )}
            <StepQuestion
              step={step}
              onAnswered={() => {
                void load();
                onChanged?.();
              }}
            />
            {stepNeedsOwner(step) && (
              <WorkControls
                issueId={step.id}
                issueStatus={step.status}
                pageRevision={`${step.orderState ?? ''}:${step.runState ?? ''}:${String(step.runExpired)}`}
                issueDescription=""
                onChanged={() => {
                  void load();
                  onChanged?.();
                }}
              />
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
