import type { IssueStatus, WaitingReason } from '../../shared/contracts.js';
import { statusLabel } from '../components/StatusPill.js';

/** Why queued work has not started, in one sentence, times in the reader's zone. */
export function waitingSentence(
  waiting: WaitingReason,
  formatTime: (iso: string) => string = (iso) => new Date(iso).toLocaleString(),
): string {
  switch (waiting.kind) {
    case 'project_paused':
      return 'This project is paused, so agents will not take new work until you resume it.';
    case 'prerequisites': {
      const names = waiting.issues.map(
        (issue) => `${issue.key} (${statusLabel(issue.status as IssueStatus)})`,
      );
      const last = names.pop()!;
      return `Waiting for ${names.length > 0 ? `${names.join(', ')} and ${last}` : last} to be done.`;
    }
    case 'duplicate':
      return `Marked as a duplicate of ${waiting.key}, so agents will not take it.`;
    case 'scope_changed':
      return 'The issue changed after this work was queued, so agents will not take it.';
    case 'missing_repository':
      return 'A repository this work needs no longer exists, so no agent can take it.';
    case 'retry_wait':
      return `The next attempt can start after ${formatTime(waiting.until)}.`;
    case 'no_agent':
      return 'No enabled agent matches this work.';
    case 'no_reviewer':
      return 'Only the agent that delivered this work matches, and it cannot review its own work.';
    case 'busy':
      return 'All matching agents are busy.';
    case 'paused':
      return waiting.cause === 'usage_cap'
        ? `The agent's runner reached its usage cap and resumes at ${formatTime(waiting.until)}.`
        : `The agent's account hit its limit; the runner resumes at ${formatTime(waiting.until)}.`;
    case 'offline':
      return 'No matching agent has checked in for over 15 minutes.';
  }
}
