import type { Priority } from '../../shared/contracts.js';

export const PRIORITIES: Priority[] = ['urgent', 'high', 'medium', 'low', 'none'];

const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: 'Urgent',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  none: 'No priority',
};

export function priorityLabel(priority: Priority): string {
  return PRIORITY_LABELS[priority];
}

export default function PriorityPill({ priority }: { priority: Priority }) {
  return (
    <span className={`pill priority-pill priority-pill--${priority}`}>
      {PRIORITY_LABELS[priority]}
    </span>
  );
}
