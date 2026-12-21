import { useEffect, useRef, useState, type ReactNode } from 'react';
import { inertOutside, slipEscapeAction } from '../lib/slip.js';

const FOCUSABLE = 'input, select, textarea, button, a[href]';

/**
 * The same entry slip as quick-create: a separate task leaves the page,
 * then closes back onto the record. Not a second page chrome.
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
      const action = slipEscapeAction({
        busy,
        dirty: dirty.current,
        defaultPrevented: event.defaultPrevented,
      });
      if (action === 'ignore') return;
      event.preventDefault();
      if (action === 'ask' && !window.confirm('Discard your changes?')) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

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
