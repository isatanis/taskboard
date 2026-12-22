import type { Db } from '../db/client.js';
import { pushSubscriptions } from '../db/schema.js';
import { safeErrorText } from '../lib/safeErrorText.js';
import { createPushService, type PushMessage, type PushServiceDeps } from './push.js';
import { claimDuePushEvents, collectPushCandidates, tryLockPushLedger } from './pushEvents.js';

export const PUSH_TICK_MS = 60_000;
/** More new items than this in one tick become a single summary. */
const SUMMARY_THRESHOLD = 3;

function summarize(messages: PushMessage[]): PushMessage[] {
  if (messages.length <= SUMMARY_THRESHOLD) return messages;
  const titles = messages.slice(0, SUMMARY_THRESHOLD).map((message) => message.title);
  return [
    {
      title: `${String(messages.length)} items need your attention`,
      body: `${titles.join(' · ')} and ${String(messages.length - titles.length)} more`,
      path: '/work',
      tag: 'taskboard-summary',
    },
  ];
}

export function createPushWatcher(db: Db, deps: PushServiceDeps = {}) {
  const now = deps.now ?? (() => new Date());
  const push = createPushService(db, deps);
  let running = false;

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const due = await db.transaction(async (tx) => {
        // Overlapping containers: whoever holds the lock does this round, so
        // nobody prunes the ledger from an older view of the board.
        if (!(await tryLockPushLedger(tx))) return [];
        const [device] = await tx
          .select({ id: pushSubscriptions.id })
          .from(pushSubscriptions)
          .limit(1);
        if (!device) return [];
        const at = now();
        return claimDuePushEvents(tx, await collectPushCandidates(db, at), at);
      });
      await push.deliver(summarize(due));
    } finally {
      running = false;
    }
  }

  return { tick };
}

export function startPushWatcher(db: Db, deps: PushServiceDeps = {}): NodeJS.Timeout {
  const watcher = createPushWatcher(db, deps);
  const timer = setInterval(() => {
    watcher.tick().catch((err: unknown) => {
      console.error(`push watcher: tick failed: ${safeErrorText(err)}`);
    });
  }, PUSH_TICK_MS);
  timer.unref();
  return timer;
}
