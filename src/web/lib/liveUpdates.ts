import { useEffect, useRef } from 'react';
import { api, ApiError } from '../api/client.js';
import type { MeResponse } from '../../shared/contracts.js';

export const LIVE_CHANGE_EVENT = 'taskboard:live-change';
export const LIVE_CATCH_UP_EVENT = 'taskboard:live-catch-up';

const COALESCE_MS = 200;

type Listener = () => void | Promise<void>;

let source: EventSource | null = null;
let openedOnce = false;
let started = false;
let catchUpOnOpen = false;

function emit(name: string): void {
  window.dispatchEvent(new Event(name));
}

function closeStream(): void {
  if (source) {
    source.close();
    source = null;
  }
}

async function sessionGone(): Promise<boolean> {
  try {
    await api<MeResponse>('/api/v1/auth/me');
    return false;
  } catch (err) {
    return err instanceof ApiError && err.status === 401;
  }
}

function openStream(): void {
  if (source || document.hidden) return;
  const next = new EventSource('/api/v1/events');
  source = next;
  next.onopen = () => {
    if (catchUpOnOpen || openedOnce) emit(LIVE_CATCH_UP_EVENT);
    openedOnce = true;
    catchUpOnOpen = false;
  };
  next.onmessage = (event) => {
    if (event.data === 'changed') emit(LIVE_CHANGE_EVENT);
  };
  next.onerror = () => {
    catchUpOnOpen = true;
    void sessionGone().then((gone) => {
      if (gone) {
        closeStream();
        window.location.assign('/login');
      }
    });
  };
}

function onVisibility(): void {
  if (document.hidden) {
    closeStream();
    openedOnce = false;
    return;
  }
  // Refetch now, then again once the stream is listening, so a commit
  // between those two moments is not missed.
  catchUpOnOpen = true;
  emit(LIVE_CATCH_UP_EVENT);
  openStream();
}

/** Opens the session stream for the signed-in shell. Hidden tabs hold none. */
export function startLiveUpdates(): () => void {
  if (started) return () => undefined;
  started = true;
  openedOnce = false;
  // The page fetched before the stream was ready; catch anything that
  // committed in that gap once the first connection opens.
  catchUpOnOpen = true;
  document.addEventListener('visibilitychange', onVisibility);
  if (!document.hidden) openStream();
  return () => {
    started = false;
    document.removeEventListener('visibilitychange', onVisibility);
    closeStream();
    openedOnce = false;
  };
}

/**
 * Runs `refresh` after a coalesced burst of change hints, and once more
 * after a reconnect or when a hidden tab is shown again.
 */
export function useLiveRefresh(refresh: Listener): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    let timer: number | undefined;
    let running = false;
    let queued = false;
    let cancelled = false;

    const run = async () => {
      if (cancelled) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        await refreshRef.current();
      } finally {
        running = false;
        if (queued && !cancelled) {
          queued = false;
          schedule();
        }
      }
    };

    const schedule = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void run();
      }, COALESCE_MS);
    };

    const onChange = () => schedule();
    const onCatchUp = () => schedule();
    window.addEventListener(LIVE_CHANGE_EVENT, onChange);
    window.addEventListener(LIVE_CATCH_UP_EVENT, onCatchUp);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener(LIVE_CHANGE_EVENT, onChange);
      window.removeEventListener(LIVE_CATCH_UP_EVENT, onCatchUp);
    };
  }, []);
}
