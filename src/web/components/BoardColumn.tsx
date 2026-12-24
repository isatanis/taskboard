import type { DragEvent } from 'react';
import { Link } from 'react-router-dom';
import type { IssueListItemResponse, IssueStatus } from '../../shared/contracts.js';
import { statusLabel } from './StatusPill.js';
import PriorityPill from './PriorityPill.js';
import RepoChips from './RepoChips.js';

export const BOARD_STATUSES: IssueStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
];

type BoardColumnProps = {
  status: IssueStatus;
  issues: IssueListItemResponse[];
  draggingId: number | null;
  isDropTarget: boolean;
  onCardDragStart: (issueId: number, event: DragEvent<HTMLAnchorElement>) => void;
  onCardDragEnd: () => void;
  onCardClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  onDragOverColumn: (status: IssueStatus, event: DragEvent<HTMLElement>) => void;
  onDragLeaveColumn: (status: IssueStatus) => void;
  onDropColumn: (status: IssueStatus, event: DragEvent<HTMLElement>) => void;
};

export default function BoardColumn({
  status,
  issues,
  draggingId,
  isDropTarget,
  onCardDragStart,
  onCardDragEnd,
  onCardClick,
  onDragOverColumn,
  onDragLeaveColumn,
  onDropColumn,
}: BoardColumnProps) {
  return (
    <section
      className={`board-column board-column--${status}${isDropTarget ? ' drop-target' : ''}`}
      aria-label={statusLabel(status)}
      onDragOver={(event) => onDragOverColumn(status, event)}
      onDragLeave={() => onDragLeaveColumn(status)}
      onDrop={(event) => onDropColumn(status, event)}
    >
      <header className="board-column-header">
        <h2>{statusLabel(status)}</h2>
        <span className="board-column-count" aria-label={`${issues.length} issues`}>
          {issues.length}
        </span>
      </header>
      <div className="board-column-body">
        {issues.length === 0 && <p className="board-empty">No issues</p>}
        {issues.map((issue) => (
          <Link
            key={issue.id}
            className={`issue-card board-card${issue.parentId !== null ? ' issue-card--sub' : ''}${draggingId === issue.id ? ' dragging' : ''}`}
            to={`/issues/${encodeURIComponent(issue.key)}`}
            aria-label={`${issue.key}: ${issue.title}`}
            draggable
            onDragStart={(event) => onCardDragStart(issue.id, event)}
            onDragEnd={onCardDragEnd}
            onClick={onCardClick}
          >
            <span className="issue-card-top">
              <span className="issue-key">{issue.key}</span>
              {issue.assigneeKind === 'agent' && (
                <span className="agent-badge">Agent</span>
              )}
            </span>
            <span className="issue-card-title">
              {issue.parentId !== null && (
                <span className="sub-issue-marker" aria-hidden="true">
                  ↳{' '}
                </span>
              )}
              {issue.title}
            </span>
            <span className="issue-card-meta">
              {issue.priority !== 'none' && <PriorityPill priority={issue.priority} />}
              {issue.subIssueCounts.total > 0 && (
                <span className="sub-progress">
                  {issue.subIssueCounts.done} done · {issue.subIssueCounts.cancelled} cancelled /{' '}
                  {issue.subIssueCounts.total}
                </span>
              )}
              {issue.parentKey !== null && (
                <span className="sub-progress" title={`Sub-issue of ${issue.parentKey}`}>
                  of {issue.parentKey}
                </span>
              )}
            </span>
            <RepoChips repositories={issue.repositories} />
          </Link>
        ))}
      </div>
    </section>
  );
}
