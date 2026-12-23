import { useState } from 'react';
import type { IssueAttachmentResponse } from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import { attachmentUrl, formatByteSize } from '../lib/attachments.js';

export default function IssueAttachments({
  files,
  error,
  onRemoved,
}: {
  files: IssueAttachmentResponse[] | null;
  error: string | null;
  onRemoved: () => Promise<void>;
}) {
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  async function remove(file: IssueAttachmentResponse) {
    if (!window.confirm(`Remove ${file.filename}?`)) return;
    setBusyId(file.id);
    setRemoveError(null);
    try {
      await api(`/api/v1/attachments/${String(file.id)}`, { method: 'DELETE' });
      await onRemoved();
    } catch (err) {
      setRemoveError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="detail-section" aria-labelledby="issue-files-title">
      <h2 id="issue-files-title">Files</h2>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {removeError !== null && (
        <p className="inline-error" role="alert">
          {removeError}
        </p>
      )}
      {files === null && error === null && <p className="state-message">Loading files…</p>}
      {files !== null && files.length === 0 && <p className="state-message">No files yet.</p>}
      {files !== null && files.length > 0 && (
        <ul className="issue-file-list">
          {files.map((file) => (
            <li key={file.id} className="issue-file-row">
              <a href={attachmentUrl(file.id)}>
                {file.filename} ({formatByteSize(file.byteSize)})
              </a>
              <button
                type="button"
                className="secondary-button"
                disabled={busyId !== null}
                onClick={() => void remove(file)}
              >
                {busyId === file.id ? 'Removing…' : 'Remove'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
