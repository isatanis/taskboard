import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  WorkOverviewItem,
  WorkOverviewResponse,
  WorkOverviewSection,
} from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import WorkOverviewItemRow from '../components/WorkOverviewItem.js';
import {
  loadWorkOverviewKeeping,
  workSectionEmptyText,
  workSectionTitle,
} from '../lib/workOverview.js';
import { useLiveRefresh } from '../lib/liveUpdates.js';

const SECTIONS: readonly WorkOverviewSection[] = [
  'needsAttention',
  'running',
  'ready',
  'delivered',
  'recentlyAccepted',
];

/** Visible-page polling bound: one refresh per 30s while the tab shows. */
const POLL_MS = 30_000;

type SectionState = Record<
  WorkOverviewSection,
  { items: WorkOverviewItem[]; total: number; nextOffset: number | null }
>;

function emptySections(): SectionState {
  return {
    needsAttention: { items: [], total: 0, nextOffset: null },
    running: { items: [], total: 0, nextOffset: null },
    ready: { items: [], total: 0, nextOffset: null },
    delivered: { items: [], total: 0, nextOffset: null },
    recentlyAccepted: { items: [], total: 0, nextOffset: null },
  };
}

function toSectionState(response: WorkOverviewResponse): SectionState {
  const state = emptySections();
  for (const section of SECTIONS) state[section] = response.sections[section];
  return state;
}

/**
 * Operator home (6A): where an owner decision is needed, what is
 * running, what is ready, what is delivered and what was recently
 * accepted — each item linking to its authoritative issue detail.
 * Refreshes on focus and on a bounded visible-page poll; replies from
 * superseded requests are ignored, and a failed refresh keeps the last
 * good lists on screen behind an announced error instead of blanking
 * them. Visiting this page marks nothing read.
 */
export default function WorkPage() {
  const [sections, setSections] = useState<SectionState>(emptySections);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busySection, setBusySection] = useState<WorkOverviewSection | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const requestSeq = useRef(0);
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;

  const load = useCallback(
    async (mode: 'replace' | 'live' | WorkOverviewSection) => {
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      const current = sectionsRef.current;
      const query = new URLSearchParams();
      if (mode === 'replace' || mode === 'live') {
        for (const section of SECTIONS) query.set(`${section}Offset`, '0');
      } else {
        for (const section of SECTIONS) {
          const offset = section === mode ? current[section].items.length : 0;
          query.set(`${section}Offset`, String(offset));
        }
        setBusySection(mode);
      }
      try {
        const response =
          mode === 'live'
            ? await loadWorkOverviewKeeping(
                Object.fromEntries(
                  SECTIONS.map((section) => [section, current[section].items.length]),
                ) as Record<WorkOverviewSection, number>,
              )
            : await api<WorkOverviewResponse>(
                `/api/v1/work/overview?${query.toString()}`,
              );
        // Ignore stale replies: a newer refresh superseded this request.
        if (requestSeq.current !== seq) return;
        setError(null);
        if (mode === 'replace' || mode === 'live') {
          setSections(toSectionState(response));
        } else {
          setSections((prev) => {
            const next = { ...prev };
            const existing = new Set(prev[mode].items.map((row) => row.issueId));
            const appended = response.sections[mode].items.filter(
              (row) => !existing.has(row.issueId),
            );
            next[mode] = {
              items: [...prev[mode].items, ...appended],
              total: response.sections[mode].total,
              nextOffset: response.sections[mode].nextOffset,
            };
            return next;
          });
        }
      } catch (err) {
        if (requestSeq.current !== seq) return;
        setError(errorMessage(err));
      } finally {
        if (requestSeq.current === seq) {
          setLoading(false);
          setBusySection(null);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void load('replace');
  }, [load, retryNonce]);

  // Refresh on focus and while the page is visible (bounded poll);
  // hidden tabs never poll, and unsaved drafts on other pages are
  // untouched because this page owns no form state. Live hints keep
  // rows loaded with Show more.
  useEffect(() => {
    const onFocus = () => {
      if (!document.hidden) void load('live');
    };
    const onVisibility = () => {
      if (!document.hidden) void load('live');
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(() => {
      if (!document.hidden) void load('live');
    }, POLL_MS);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [load]);

  useLiveRefresh(() => load('live'));

  const attentionTotal = sections.needsAttention.total;

  return (
    <main className="page">
      <h1>
        Work
        {!loading && attentionTotal > 0 && (
          <span className="record-count">{attentionTotal} need attention</span>
        )}
      </h1>
      <p className="state-message">
        What needs you, what agents are doing, and what just finished. Open an item to act on its
        issue. Inbox is for unread updates.
      </p>

      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setRetryNonce((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      )}

      {loading && (
        <p className="state-message" aria-busy="true">
          Loading work…
        </p>
      )}

      {!loading &&
        SECTIONS.map((section) => {
          const state = sections[section];
          return (
            <section
              key={section}
              className={`detail-section${state.items.length === 0 ? ' detail-section--empty' : ''}`}
              aria-labelledby={`work-${section}-title`}
            >
              <h2 id={`work-${section}-title`}>
                {workSectionTitle(section)}
                <span className="record-count">{state.total}</span>
              </h2>
              {state.items.length === 0 ? (
                <p className="state-message">{workSectionEmptyText(section)}</p>
              ) : (
                <ol className={`inbox-list${section === 'running' ? ' job-slips' : ''}`}>
                  {state.items.map((item) => (
                    <WorkOverviewItemRow key={item.issueId} item={item} />
                  ))}
                </ol>
              )}
              {state.nextOffset !== null && (
                <button
                  type="button"
                  className="secondary-button work-show-more"
                  disabled={busySection === section}
                  onClick={() => void load(section)}
                >
                  {busySection === section
                    ? 'Loading…'
                    : `Show more (${String(state.items.length)} of ${String(state.total)})`}
                </button>
              )}
            </section>
          );
        })}
    </main>
  );
}
