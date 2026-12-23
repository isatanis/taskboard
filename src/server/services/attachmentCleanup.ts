import type { Db } from '../db/client.js';
import { safeErrorText } from '../lib/safeErrorText.js';
import { deleteExpiredDraftAttachments } from './attachments.js';

export const ATTACHMENT_CLEANUP_TICK_MS = 60_000;

export interface AttachmentCleanupHandle {
  stop: () => Promise<void>;
}

export function startAttachmentDraftCleanup(
  db: Db,
  intervalMs = ATTACHMENT_CLEANUP_TICK_MS,
  now: () => Date = () => new Date(),
): AttachmentCleanupHandle {
  let stopped = false;
  let current: Promise<void> | undefined;

  async function tick(): Promise<void> {
    await deleteExpiredDraftAttachments(db, now());
  }

  void tick().catch((err: unknown) => {
    console.error(`attachment draft cleanup: tick failed: ${safeErrorText(err)}`);
  });

  const timer = setInterval(() => {
    if (stopped || current !== undefined) return;
    current = tick()
      .catch((err: unknown) => {
        console.error(`attachment draft cleanup: tick failed: ${safeErrorText(err)}`);
      })
      .finally(() => {
        current = undefined;
      });
  }, intervalMs);
  timer.unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (current !== undefined) await current;
    },
  };
}
