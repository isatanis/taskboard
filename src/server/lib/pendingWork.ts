/**
 * Work that may still need the database pool although no response is waiting
 * for it: a handler whose client hung up, an MCP tool behind an already
 * returned stream, a fire-and-forget task. Shutdown waits for all of it.
 */
const pending = new Set<Promise<unknown>>();

export function trackPendingWork<T>(work: T): T {
  if (work instanceof Promise) {
    const done = () => {
      pending.delete(work);
    };
    pending.add(work);
    work.then(done, done);
  }
  return work;
}

export async function waitForPendingWork(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

/** For tests: drop work that will never settle. */
export function resetPendingWork(): void {
  pending.clear();
}
