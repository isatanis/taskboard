import { useEffect, type ReactNode } from 'react';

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
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  return (
    <div
      className="quick-create-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="quick-create-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <h2 className="quick-create-title">{title}</h2>
        {children}
      </div>
    </div>
  );
}
