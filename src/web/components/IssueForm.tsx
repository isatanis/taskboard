import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  AssigneeKind,
  IssueDetailResponse,
  Priority,
  UpdateIssueRequest,
} from '../../shared/contracts.js';
import { ApiError } from '../api/client.js';
import { PRIORITIES, priorityLabel } from './PriorityPill.js';

const ASSIGNEE_OPTIONS: { value: AssigneeKind; label: string }[] = [
  { value: 'unassigned', label: 'Unassigned' },
  { value: 'user', label: 'User' },
  { value: 'agent', label: 'Agent' },
];

export default function IssueForm({
  issue,
  onSave,
}: {
  issue: IssueDetailResponse;
  onSave: (patch: UpdateIssueRequest) => Promise<void>;
}) {
  const submitting = useRef(false);
  const [title, setTitle] = useState(issue.title);
  const [descriptionMd, setDescriptionMd] = useState(issue.descriptionMd);
  const [acceptanceCriteriaMd, setAcceptanceCriteriaMd] = useState(
    issue.acceptanceCriteriaMd ?? '',
  );
  const [priority, setPriority] = useState<Priority>(issue.priority);
  const [labelsText, setLabelsText] = useState(issue.labels.join(', '));
  const [assigneeKind, setAssigneeKind] = useState<AssigneeKind>(issue.assigneeKind);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (dirty) return;
    setTitle(issue.title);
    setDescriptionMd(issue.descriptionMd);
    setAcceptanceCriteriaMd(issue.acceptanceCriteriaMd ?? '');
    setPriority(issue.priority);
    setLabelsText(issue.labels.join(', '));
    setAssigneeKind(issue.assigneeKind);
  }, [issue, dirty]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    if (title.trim() === '') {
      setError('Title is required');
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSave({
        title: title.trim(),
        descriptionMd,
        acceptanceCriteriaMd: acceptanceCriteriaMd.trim() === '' ? null : acceptanceCriteriaMd,
        priority,
        labels: labelsText
          .split(',')
          .map((label) => label.trim())
          .filter((label) => label !== ''),
        assigneeKind,
      });
      setDirty(false);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : 'Something went wrong. Please try again.',
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <form className="auth-form" onSubmit={onSubmit} noValidate={false}>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}

      <div className="field">
        <label htmlFor="issue-form-title">Title</label>
        <input
          id="issue-form-title"
          type="text"
          value={title}
          onChange={(event) => {
            setDirty(true);
            setTitle(event.target.value);
          }}
          required
        />
      </div>

      <div className="field">
        <label htmlFor="issue-form-description">Description (Markdown)</label>
        <textarea
          id="issue-form-description"
          rows={6}
          value={descriptionMd}
          onChange={(event) => {
            setDirty(true);
            setDescriptionMd(event.target.value);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="issue-form-acceptance">Acceptance criteria (Markdown)</label>
        <textarea
          id="issue-form-acceptance"
          rows={4}
          value={acceptanceCriteriaMd}
          onChange={(event) => {
            setDirty(true);
            setAcceptanceCriteriaMd(event.target.value);
          }}
        />
        <span className="field-hint">Leave empty to clear.</span>
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="issue-form-priority">Priority</label>
          <select
            id="issue-form-priority"
            value={priority}
            onChange={(event) => {
              setDirty(true);
              setPriority(event.target.value as Priority);
            }}
          >
            {PRIORITIES.map((option) => (
              <option key={option} value={option}>
                {priorityLabel(option)}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="issue-form-assignee">Assignee</label>
          <select
            id="issue-form-assignee"
            value={assigneeKind}
            onChange={(event) => {
              setDirty(true);
              setAssigneeKind(event.target.value as AssigneeKind);
            }}
          >
            {ASSIGNEE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="field">
        <label htmlFor="issue-form-labels">Labels</label>
        <input
          id="issue-form-labels"
          type="text"
          value={labelsText}
          placeholder="bug, backend"
          onChange={(event) => {
            setDirty(true);
            setLabelsText(event.target.value);
          }}
        />
        <span className="field-hint">Comma-separated.</span>
      </div>

      <button type="submit" className="primary-button" disabled={busy}>
        {busy ? 'Saving…' : 'Save changes'}
      </button>
    </form>
  );
}
