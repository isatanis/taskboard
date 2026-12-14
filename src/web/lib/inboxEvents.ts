/**
 * Dispatched on `window` after any inbox mutation (mark read/snooze, incl.
 * the issue page marking items read on open). The shell in `App.tsx`
 * listens for it to refetch the navigation unread badge, since there is no
 * client state library to share that count.
 */
export const INBOX_CHANGED_EVENT = 'taskboard:inbox-changed';

export function dispatchInboxChanged(): void {
  window.dispatchEvent(new CustomEvent(INBOX_CHANGED_EVENT));
}
