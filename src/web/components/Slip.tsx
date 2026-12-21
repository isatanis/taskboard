import { useEffect, useRef, useState, type ReactNode } from 'react';
import { inertOutside, slipEscapeAction } from '../lib/slip.js';

const FOCUSABLE = 'input, select, textarea, button, a[href]';

/**
 * The same entry slip as quick-create: a separate task leaves the page,
 * then closes back onto the record. Not a second page chrome.
 *
 * Not a native `<dialog>`: its top layer would cover the command palette.
 */
export default function Slip({
  title,
  busy = false,
  onClose,
  children,
}: {
  title: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const dirty = useRef(false);
  // Read during the first render: a child's autoFocus moves focus before effects run.
  const [opener] = useState(() => document.activeElement);

  useEffect(() => {
    const backdrop = backdropRef.current;
    const dialog = dialogRef.current;
    if (backdrop === null || dialog === null) return;
    const restore = inertOutside(backdrop);
    if (!dialog.contains(document.activeElement)) {
      const first = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].find(
        (element) => !element.matches(':disabled'),
      );
      (first ?? dialog).focus();
    }
    return () => {
      restore();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [opener]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target as Node;
      const action = slipEscapeAction({
        busy,
        dirty: dirty.current,
        defaultPrevented: event.defaultPrevented,
        ownsFocus: target === document.body || (backdropRef.current?.contains(target) ?? false),
      });
      if (action === 'ignore') return;
      event.preventDefault();
      if (action === 'ask' && !window.confirm('Discard your changes?')) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  // The command palette could navigate away and lose the pending result,
  // such as a token that is only shown once.
  useEffect(() => {
    if (!busy) return;
    const block = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', block, true);
    return () => window.removeEventListener('keydown', block, true);
  }, [busy]);

  return (
    <div
      ref={backdropRef}
      className="quick-create-backdrop"
      onMouseDown={(event) => {
        // A stray click must neither discard the entry nor drop focus.
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
      <div
        ref={dialogRef}
        className="quick-create-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onChange={() => {
          dirty.current = true;
        }}
        onClick={(event) => {
          // Markdown toolbar edits change the text without a change event.
          if ((event.target as HTMLElement).closest('.md-editor-action') !== null) {
            dirty.current = true;
          }
        }}
      >
        <h2 className="quick-create-title">{title}</h2>
        {children}
      </div>
    </div>
  );
}
