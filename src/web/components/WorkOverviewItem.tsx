import { Link } from 'react-router-dom';
import type { WorkOverviewItem as WorkOverviewItemData } from '../../shared/contracts.js';
import {
  workItemActionLabel,
  workItemKindLabel,
} from '../lib/workOverview.js';
import { waitingSentence } from '../lib/waitingSentence.js';
import {
  criterionMarkdown,
  evidenceSummary,
  holdSentence,
  WORK_KIND_LABELS,
  WORK_STATE_LABELS,
} from '../lib/workLabels.js';
import Markdown from './Markdown.js';
import StatusPill, { statusLabel } from './StatusPill.js';

function formatInstant(iso: string | null): string {
  if (iso === null) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * One operator-overview row (6A). Display only: every action routes to
 * the authoritative issue detail, where the existing question-answer
 * form and 4C WorkControls own execution — this component never posts
 * a mutation, so there is no second completion source to drift.
 */
export default function WorkOverviewItem({ item }: { item: WorkOverviewItemData }) {
  const detailPath = `/issues/${encodeURIComponent(item.issueKey)}`;
  // A held row's summary and blocker carry the raw hold code.
  const hold =
    item.attentionKind === 'held' && item.order?.state === 'held' && item.blocker !== null
      ? holdSentence(item.blocker)
      : null;
  const waiting = item.waiting ? waitingSentence(item.waiting) : null;
  // For these the kind label and summary already say what the blocker would.
  const blockerRepeats =
    waiting !== null ||
    hold !== null ||
    item.blocker === item.summary ||
    item.attentionKind === 'open_question' ||
    item.attentionKind === 'owner_review' ||
    item.attentionKind === 'failed_evidence';
  return (
    <li className="work-overview-item">
      <div className="work-overview-main">
        <div className="work-overview-top">
          <span className="inbox-kind">{workItemKindLabel(item)}</span>
          <StatusPill status={item.status} />
        </div>
        <Link className="inbox-issue-link" to={detailPath}>
          {item.issueKey} · {item.title}
        </Link>
        {item.question === null && (
          <p className="work-overview-summary">{hold ?? waiting ?? item.summary}</p>
        )}
        {item.blocker !== null && !blockerRepeats && (
          <p className="work-overview-blocker">Blocker: {item.blocker}</p>
        )}

        {item.question !== null && (
          <div className="work-overview-question">
            <Markdown>{item.question.questionMd}</Markdown>
          </div>
        )}

        {(item.run !== null || item.order !== null) && (
          <ul className="work-overview-facts" aria-label="Run facts">
            {item.run !== null && (
              <li>
                Run #{String(item.run.id)} · attempt {String(item.run.attempt)} ·{' '}
                {item.run.actor} · {item.run.state}
              </li>
            )}
            {item.run?.state === 'running' && (
              <li>
                Last heartbeat {formatInstant(item.run.heartbeatAt)} · active until{' '}
                {formatInstant(item.run.expiresAt)}
              </li>
            )}
            {item.order !== null && (
              <li>
                Plan #{String(item.order.id)} · {WORK_KIND_LABELS[item.order.kind]} ·{' '}
                {WORK_STATE_LABELS[item.order.state]} · version{' '}
                {String(item.order.scopeVersion)}
              </li>
            )}
          </ul>
        )}

        {item.criteria.length > 0 && (
          <details className="work-overview-criteria">
            <summary>{evidenceSummary(item.criteria)}</summary>
            <ul className="work-check-list" aria-label="Criteria and evidence">
              {item.criteria.map((criterion) => (
                <li key={criterion.id}>
                  <span
                    className={`chip work-check${
                      criterion.result !== null ? ` work-check--${criterion.result}` : ''
                    }`}
                  >
                    {criterion.id}: {criterion.result ?? 'no evidence yet'}
                  </span>
                  <Markdown>{criterionMarkdown(criterion.text)}</Markdown>
                </li>
              ))}
            </ul>
          </details>
        )}

        {item.delivery !== null && (
          <div className="work-overview-delivery">
            <Markdown>{item.delivery.summary}</Markdown>
            {item.delivery.artifacts.length > 0 && (
              <ul className="work-scope-list" aria-label="Delivery artifacts">
                {item.delivery.artifacts.map((artifact) => (
                  <li key={artifact.role}>
                    <strong>{artifact.role}</strong> ({artifact.kind}):{' '}
                    {artifact.role === 'proposal' && artifact.kind === 'report' ? (
                      'open the issue to read it'
                    ) : isUrl(artifact.value) ? (
                      <a href={artifact.value} target="_blank" rel="noopener noreferrer">
                        {artifact.value}
                      </a>
                    ) : (
                      <code className="mono-input">{artifact.value}</code>
                    )}
                    {artifact.headSha !== null && (
                      <>
                        {' '}
                        head <code className="mono-input">{artifact.headSha}</code>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {item.dependencies.length > 0 && (
          <p className="work-overview-blocker">
            Waiting on:{' '}
            {item.dependencies.map((dependency) => (
              <span key={dependency.issueId}>
                <Link to={`/issues/${encodeURIComponent(dependency.key)}`}>
                  {dependency.key}
                </Link>{' '}
                ({statusLabel(dependency.status)}){' '}
              </span>
            ))}
          </p>
        )}
        {item.duplicateOf !== null && (
          <p className="work-overview-blocker">
            Duplicate of{' '}
            <Link to={`/issues/${encodeURIComponent(item.duplicateOf.key)}`}>
              {item.duplicateOf.key}
            </Link>{' '}
            ({statusLabel(item.duplicateOf.status)})
          </p>
        )}
      </div>
      <div className="work-overview-actions">
        <Link className="secondary-button work-overview-action" to={detailPath}>
          {workItemActionLabel(item)}
        </Link>
      </div>
    </li>
  );
}
