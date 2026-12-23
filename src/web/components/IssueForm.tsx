import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { IssueDetailResponse, UpdateIssueRequest } from '../../shared/contracts.js';
import { ApiError } from '../api/client.js';
import MarkdownEditor from './MarkdownEditor.js';

export default function IssueForm({
  issue,
  attachmentIds = null,
  onSave,
  onCancel,
}: {
  issue: IssueDetailResponse;
  attachmentIds?: readonly number[] | null;
  onSave: (patch: UpdateIssueRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const submitting = useRef(false);
  const [title, setTitle] = useState(issue.title);
  const [descriptionMd, setDescriptionMd] = useState(issue.descriptionMd);
  const [acceptanceCriteriaMd, setAcceptanceCriteriaMd] = useState(
    issue.acceptanceCriteriaMd ?? '',
  );
  const [labelsText, setLabelsText] = useState(issue.labels.join(', '));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (dirty) return;
    setTitle(issue.title);
    setDescriptionMd(issue.descriptionMd);
    setAcceptanceCriteriaMd(issue.acceptanceCriteriaMd ?? '');
    setLabelsText(issue.labels.join(', '));
  }, [issue, dirty]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || uploading) return;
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
        labels: labelsText
          .split(',')
          .map((label) => label.trim())
          .filter((label) => label !== ''),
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
    <form className="auth-form" onSubmit={onSubmit}>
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
          autoFocus
          onChange={(event) => {
            setDirty(true);
            setTitle(event.target.value);
          }}
          required
        />
      </div>

      <div className="field">
        <label htmlFor="issue-form-description">Description (Markdown)</label>
        <MarkdownEditor
          id="issue-form-description"
          rows={6}
          value={descriptionMd}
          upload={{ kind: 'issue', issueId: issue.id }}
          attachmentIds={attachmentIds}
          onUploadingChange={setUploading}
          onChange={(next) => {
            setDirty(true);
            setDescriptionMd(next);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="issue-form-acceptance">Acceptance criteria (Markdown)</label>
        <MarkdownEditor
          id="issue-form-acceptance"
          rows={4}
          value={acceptanceCriteriaMd}
          onChange={(next) => {
            setDirty(true);
            setAcceptanceCriteriaMd(next);
          }}
        />
        <span className="field-hint">Leave empty to clear.</span>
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

      <div className="quick-create-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy || uploading}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </form>
  );
}
