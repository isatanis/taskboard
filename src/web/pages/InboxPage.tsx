import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  InboxActionResponse,
  InboxItemResponse,
  InboxUnreadCountResponse,
  SnoozePreset,
  WorkOverviewItem,
  WorkOverviewResponse,
} from '../../shared/contracts.js';
import { api, errorMessage, jsonInit } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
import { useLiveRefresh } from '../lib/liveUpdates.js';
import { loadWorkOverviewKeeping } from '../lib/workOverview.js';
import { plainSnippet } from '../lib/inboxSnippet.js';
import { statusLabel } from '../components/StatusPill.js';
import WorkOverviewItemRow from '../components/WorkOverviewItem.js';
import { formatDate } from '../lib/workLabels.js';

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
        {item.snippet !== null && <p className="inbox-snippet">{plainSnippet(item.snippet)}</p>}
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

  // Unresolved actions (6A): the work overview's needsAttention section,
  // a different fact from unread history — answering/accepting/stopping
  // on the issue clears it, read/snooze never does.
  const [tab, setTab] = useState<'actions' | 'history'>('history');
  const [attentionItems, setAttentionItems] = useState<WorkOverviewItem[]>([]);
  const [attentionTotal, setAttentionTotal] = useState(0);
  const [attentionNextOffset, setAttentionNextOffset] = useState<number | null>(null);
  const [attentionLoading, setAttentionLoading] = useState(true);
  const [attentionError, setAttentionError] = useState<string | null>(null);
  const [attentionBusy, setAttentionBusy] = useState(false);
  const [attentionCount, setAttentionCount] = useState<number | null>(null);
  const attentionSeq = useRef(0);
  const attentionItemsRef = useRef(attentionItems);
  attentionItemsRef.current = attentionItems;

  const loadAttention = useCallback(async (mode: 'replace' | 'append' | 'live') => {
    const seq = attentionSeq.current + 1;
    attentionSeq.current = seq;
    const offset =
      mode === 'append' ? attentionItemsRef.current.length : 0;
    if (mode === 'append') setAttentionBusy(true);
    try {
      const response =
        mode === 'live'
          ? await loadWorkOverviewKeeping({
              needsAttention: attentionItemsRef.current.length,
            })
          : await api<WorkOverviewResponse>(
              `/api/v1/work/overview?needsAttentionOffset=${String(offset)}`,
            );
      if (attentionSeq.current !== seq) return;
      const page = response.sections.needsAttention;
      setAttentionTotal(page.total);
      setAttentionNextOffset(page.nextOffset);
      setAttentionError(null);
      setAttentionItems((prev) => {
        if (mode === 'replace' || mode === 'live') return page.items;
        const seen = new Set(prev.map((row) => row.issueId));
        return [...prev, ...page.items.filter((row) => !seen.has(row.issueId))];
      });
    } catch (err) {
      if (attentionSeq.current !== seq) return;
      setAttentionError(errorMessage(err));
    } finally {
      if (attentionSeq.current === seq) {
        setAttentionLoading(false);
        setAttentionBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadAttention('replace');
    api<InboxUnreadCountResponse>('/api/v1/inbox/unread-count')
      .then((counts) => setAttentionCount(counts.attentionCount))
      .catch(() => setAttentionCount(null));
    const onFocus = () => void loadAttention('live');
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadAttention]);

  const historySeq = useRef(0);
  const unreadFirstRef = useRef(unreadFirst);
  unreadFirstRef.current = unreadFirst;

  const loadHistory = useCallback(async (mode: 'initial' | 'live') => {
    const seq = historySeq.current + 1;
    historySeq.current = seq;
    if (mode === 'initial') {
      setLoading(true);
      setError(null);
    }
    const query = unreadFirstRef.current ? '?order=unread_first' : '';
    try {
      const rows = await api<InboxItemResponse[]>(`/api/v1/inbox${query}`);
      if (historySeq.current !== seq) return;
      setItems(rows);
      setError(null);
    } catch (err: unknown) {
      if (historySeq.current !== seq) return;
      setError(errorMessage(err));
    } finally {
      if (historySeq.current === seq) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory('initial');
  }, [unreadFirst, retryNonce, loadHistory]);

  useLiveRefresh(async () => {
    await Promise.all([
      loadHistory('live'),
      loadAttention('live'),
      api<InboxUnreadCountResponse>('/api/v1/inbox/unread-count')
        .then((counts) => setAttentionCount(counts.attentionCount))
        .catch(() => undefined),
    ]);
  });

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
        {!loading && !error && <span className="record-count">{unreadCount} unread updates</span>}
        {attentionCount !== null && (
          <span className="record-count">{attentionCount} need action</span>
        )}
      </h1>

      <div className="inbox-tabs" role="tablist" aria-label="Inbox views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'actions'}
          className={`secondary-button inbox-tab${tab === 'actions' ? ' active' : ''}`}
          onClick={() => setTab('actions')}
        >
          Actions needed{attentionTotal > 0 ? ` (${String(attentionTotal)})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={`secondary-button inbox-tab${tab === 'history' ? ' active' : ''}`}
          onClick={() => setTab('history')}
        >
          History
        </button>
      </div>

      {tab === 'actions' ? (
        <>
          <p className="state-message">
            These items still need a decision on the issue. The same list lives on{' '}
            <Link to="/work">Work</Link>. Marking updates read does not clear an action.
          </p>
          {attentionError !== null && (
            <div className="inline-error" role="alert">
              <p>{attentionError}</p>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void loadAttention('replace')}
              >
                Retry
              </button>
            </div>
          )}
          {attentionLoading && attentionItems.length === 0 && attentionError === null && (
            <p className="state-message" aria-busy="true">
              Loading actions…
            </p>
          )}
          {!attentionLoading && attentionError === null && attentionItems.length === 0 && (
            <p className="state-message">No unresolved actions — nothing needs your decision.</p>
          )}
          {attentionItems.length > 0 && (
            <section className="detail-section" aria-labelledby="inbox-actions-title">
              <h2 id="inbox-actions-title">
                Unresolved actions<span className="record-count">{attentionTotal}</span>
              </h2>
              <ol className="inbox-list">
                {attentionItems.map((item) => (
                  <WorkOverviewItemRow key={item.issueId} item={item} />
                ))}
              </ol>
              {attentionNextOffset !== null && (
                <button
                  type="button"
                  className="secondary-button work-show-more"
                  disabled={attentionBusy}
                  onClick={() => void loadAttention('append')}
                >
                  {attentionBusy
                    ? 'Loading…'
                    : `Show more (${String(attentionItems.length)} of ${String(attentionTotal)})`}
                </button>
              )}
            </section>
          )}
        </>
      ) : (
        <>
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
          <p className="state-message">
            Unread updates from agents and pull requests. Open an issue to mark its items read.
            Decisions still waiting on you are on <Link to="/work">Work</Link>.
          </p>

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
            <p className="state-message">Inbox zero — no updates.</p>
          )}

          {needsReview.length > 0 && (
            <section className="detail-section" aria-labelledby="inbox-needs-review-title">
              <h2 id="inbox-needs-review-title">Delivery updates</h2>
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
        </>
      )}
    </main>
  );
}
