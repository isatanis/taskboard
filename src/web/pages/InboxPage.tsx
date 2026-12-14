import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  InboxActionResponse,
  InboxItemResponse,
  SnoozePreset,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
import { statusLabel } from '../components/StatusPill.js';

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function kindLabel(item: InboxItemResponse): string {
  switch (item.kind) {
    case 'agent_comment':
      return 'Agent comment';
    case 'agent_completion':
      return 'Agent reported completion';
    case 'agent_claimed':
      return 'Agent claimed this issue';
    case 'agent_status_changed':
      return item.toStatus !== null
        ? `Agent changed status to ${statusLabel(item.toStatus)}`
        : 'Agent changed status';
    case 'pr_linked':
      return 'Pull request linked';
    case 'pr_merged':
      return 'Pull request merged';
    case 'issue_created':
      return 'Issue created by agent';
  }
}

function itemKey(item: InboxItemResponse): string {
  return `${item.sourceKind}:${item.sourceId}`;
}

function InboxItemRow({
  item,
  snoozeBusy,
  onSnooze,
}: {
  item: InboxItemResponse;
  snoozeBusy: boolean;
  onSnooze: (item: InboxItemResponse, preset: SnoozePreset) => void;
}) {
  return (
    <li className={`inbox-item${item.read ? ' read' : ''}`}>
      <div className="inbox-item-main">
        <div className="inbox-item-top">
          {!item.read && <span className="inbox-unread-dot" aria-label="Unread" />}
          <span className="inbox-kind">{kindLabel(item)}</span>
          <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time>
        </div>
        <Link className="inbox-issue-link" to={`/issues/${item.issue.key}`}>
          {item.issue.key} · {item.issue.title}
        </Link>
        {item.snippet !== null && <p className="inbox-snippet">{item.snippet}</p>}
        {item.pullRequestUrl !== null && (
          <p className="inbox-pr-line">
            <a href={item.pullRequestUrl} target="_blank" rel="noopener noreferrer">
              View pull request
            </a>
          </p>
        )}
      </div>
      <div className="inbox-item-actions">
        <button
          type="button"
          className="secondary-button inbox-snooze-button"
          disabled={snoozeBusy}
          onClick={() => onSnooze(item, 'tomorrow')}
        >
          Tomorrow
        </button>
        <button
          type="button"
          className="secondary-button inbox-snooze-button"
          disabled={snoozeBusy}
          onClick={() => onSnooze(item, 'next_week')}
        >
          Next week
        </button>
      </div>
    </li>
  );
}

export default function InboxPage() {
  const [items, setItems] = useState<InboxItemResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [unreadFirst, setUnreadFirst] = useState(false);
  const [markAllBusy, setMarkAllBusy] = useState(false);
  const [snoozeBusyKey, setSnoozeBusyKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const query = unreadFirst ? '?order=unread_first' : '';
    api<InboxItemResponse[]>(`/api/v1/inbox${query}`)
      .then((rows) => {
        if (!cancelled) setItems(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [unreadFirst, retryNonce]);

  async function markAllRead() {
    if (markAllBusy) return;
    setMarkAllBusy(true);
    setActionError(null);
    try {
      await api<InboxActionResponse>('/api/v1/inbox/read-all', jsonInit('POST', {}));
      dispatchInboxChanged();
      setRetryNonce((n) => n + 1);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setMarkAllBusy(false);
    }
  }

  async function snooze(item: InboxItemResponse, preset: SnoozePreset) {
    const key = itemKey(item);
    if (snoozeBusyKey !== null) return;
    setSnoozeBusyKey(key);
    setActionError(null);
    try {
      await api<InboxActionResponse>(
        `/api/v1/inbox/${item.sourceKind}/${String(item.sourceId)}/snooze`,
        jsonInit('POST', { preset }),
      );
      dispatchInboxChanged();
      setRetryNonce((n) => n + 1);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setSnoozeBusyKey(null);
    }
  }

  const unreadCount = items.filter((item) => !item.read).length;
  const needsReview = items.filter((item) => item.group === 'needs_review');
  const otherUpdates = items.filter((item) => item.group === 'other');

  return (
    <main className="page">
      <h1>
        Inbox
        {!loading && !error && <span className="record-count">{unreadCount}</span>}
      </h1>

      <section className="inbox-toolbar" aria-label="Inbox actions">
        <label className="toggle-label" htmlFor="inbox-unread-first">
          <input
            id="inbox-unread-first"
            type="checkbox"
            checked={unreadFirst}
            onChange={(event) => setUnreadFirst(event.target.checked)}
          />
          Unread first
        </label>
        <button
          type="button"
          className="secondary-button inbox-mark-all"
          disabled={markAllBusy || unreadCount === 0}
          onClick={() => void markAllRead()}
        >
          {markAllBusy ? 'Marking…' : 'Mark all read'}
        </button>
      </section>

      {actionError !== null && (
        <p className="inline-error" role="alert">
          {actionError}
        </p>
      )}

      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" className="secondary-button" onClick={() => setRetryNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {loading && items.length === 0 && error === null && (
        <p className="state-message" aria-busy="true">
          Loading inbox…
        </p>
      )}

      {!loading && error === null && items.length === 0 && (
        <p className="state-message">Inbox zero — nothing needs your attention.</p>
      )}

      {needsReview.length > 0 && (
        <section className="detail-section" aria-labelledby="inbox-needs-review-title">
          <h2 id="inbox-needs-review-title">Needs review</h2>
          <ol className="inbox-list">
            {needsReview.map((item) => (
              <InboxItemRow
                key={itemKey(item)}
                item={item}
                snoozeBusy={snoozeBusyKey === itemKey(item)}
                onSnooze={(entry, preset) => void snooze(entry, preset)}
              />
            ))}
          </ol>
        </section>
      )}

      {otherUpdates.length > 0 && (
        <section className="detail-section" aria-labelledby="inbox-other-title">
          <h2 id="inbox-other-title">Other updates</h2>
          <ol className="inbox-list">
            {otherUpdates.map((item) => (
              <InboxItemRow
                key={itemKey(item)}
                item={item}
                snoozeBusy={snoozeBusyKey === itemKey(item)}
                onSnooze={(entry, preset) => void snooze(entry, preset)}
              />
            ))}
          </ol>
        </section>
      )}
    </main>
  );
}
