import { useEffect, useRef, type ReactNode } from 'react';

/** A quiet button that opens a short list of secondary actions. */
export default function ActionMenu({
  label,
  disabled = false,
  children,
}: {
  label: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const close = (event: Event) => {
      const menu = ref.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) {
        menu.open = false;
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('focusin', close);
    };
  }, []);

  return (
    <details
      ref={ref}
      className="action-menu"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !ref.current?.open) return;
        ref.current.open = false;
        ref.current.querySelector('summary')?.focus();
      }}
    >
      <summary
        className="secondary-button"
        aria-disabled={disabled}
        onClick={(event) => {
          if (disabled) event.preventDefault();
        }}
      >
        {label}
      </summary>
      <div
        className="action-menu-items"
        role="group"
        aria-label={label}
        onClick={() => {
          if (!ref.current) return;
          ref.current.open = false;
          // The chosen item is hidden now; without this, focus drops to the page.
          ref.current.querySelector('summary')?.focus();
        }}
      >
        {children}
      </div>
    </details>
  );
}
