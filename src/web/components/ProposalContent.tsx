import { Link } from 'react-router-dom';
import type { WorkProposalContent, WorkProposalResponse } from '../../shared/contracts.js';
import { formatDate } from '../lib/workLabels.js';
import Markdown from './Markdown.js';

function LineList({ title, lines }: { title: string; lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <>
      <h3>{title}</h3>
      <ul>
        {lines.map((line) => (
          <li key={line}>
            <Markdown>{line}</Markdown>
          </li>
        ))}
      </ul>
    </>
  );
}

/** What an agent proposed, each part once. The issue's own text is not repeated here. */
export function ProposalContent({ content }: { content: WorkProposalContent }) {
  return (
    <div className="proposal-content">
      <h3>Objective</h3>
      <Markdown>{content.objective}</Markdown>
      <LineList title="Non-goals" lines={content.nonGoals} />
      <LineList title="Proposed criteria" lines={content.criteria} />
      <LineList title="Unresolved decisions" lines={content.unresolvedDecisions} />
      {content.testPlan.trim() !== '' && (
        <>
          <h3>Test plan</h3>
          <Markdown>{content.testPlan}</Markdown>
        </>
      )}
      {content.candidateDuplicateKeys.length > 0 && (
        <p className="state-message">
          Candidate duplicates suggested by the agent: {content.candidateDuplicateKeys.join(', ')}{' '}
          (suggestions only — no links are created).
        </p>
      )}
      {content.children.length > 0 && (
        <>
          <h3>Proposed child drafts</h3>
          <ul className="sub-issue-list">
            {content.children.map((child) => (
              <li key={child.localId} className="sub-issue-row">
                <span>
                  <code>{child.localId}</code> — {child.title}
                  {child.dependsOnLocalIds.length > 0 &&
                    ` (depends on ${child.dependsOnLocalIds.join(', ')})`}
                  {child.repositoryIds.length > 0 &&
                    ` · repositories ${child.repositoryIds.map((id) => `#${String(id)}`).join(', ')}`}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** An applied or rejected proposal: one line with its state, details on demand. */
export function DecidedProposal({ proposal }: { proposal: WorkProposalResponse }) {
  return (
    <details className="work-disclosure">
      <summary>
        Proposal #{String(proposal.id)} <strong>{proposal.state}</strong>
        {proposal.appliedAt !== null && ` · ${formatDate(proposal.appliedAt)}`}
        {proposal.childKeys.length > 0 && ` · ${String(proposal.childKeys.length)} draft(s)`}
      </summary>
      <p className="state-message">
        Decision revision {String(proposal.revision)}, submitted against scope v
        {String(proposal.sourceScopeVersion)}.
      </p>
      <ProposalContent content={proposal.content} />
      {proposal.childKeys.length > 0 && (
        <p className="state-message">
          Applied drafts:{' '}
          {proposal.childKeys.map((key) => (
            <span key={key}>
              <Link to={`/issues/${encodeURIComponent(key)}`}>
                <span className="issue-key">{key}</span>
              </Link>{' '}
            </span>
          ))}
        </p>
      )}
    </details>
  );
}
