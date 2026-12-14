import type { IssueStatus } from '../../shared/contracts.js';

export const ISSUE_STATUSES: IssueStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
];

const STATUS_LABELS: Record<IssueStatus, string> = {
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  blocked: 'Blocked',
  review: 'Review',
  done: 'Done',
  cancelled: 'Cancelled',
};

export function statusLabel(status: IssueStatus): string {
  return STATUS_LABELS[status];
}

export default function StatusPill({ status }: { status: IssueStatus }) {
  return <span className={`pill status-pill status-pill--${status}`}>{STATUS_LABELS[status]}</span>;
}
