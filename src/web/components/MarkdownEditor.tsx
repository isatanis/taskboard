import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import {
  applyMarkdownAction,
  continueMarkdownBlock,
  diffReplacement,
  indentMarkdownList,
  pasteUrlOverSelection,
  type MarkdownAction,
  type MarkdownEdit,
  type MarkdownSelection,
} from '../lib/markdownEditor.js';
import Markdown from './Markdown.js';

const TOOLBAR: { action: MarkdownAction; label: string }[] = [
  { action: 'heading', label: 'Heading' },
  { action: 'bold', label: 'Bold' },
  { action: 'italic', label: 'Italic' },
  { action: 'strike', label: 'Strikethrough' },
  { action: 'quote', label: 'Quote' },
  { action: 'code', label: 'Code' },
  { action: 'codeblock', label: 'Code block' },
  { action: 'link', label: 'Link' },
  { action: 'ul', label: 'Bulleted list' },
  { action: 'ol', label: 'Numbered list' },
  { action: 'task', label: 'Task list' },
];

const MAX_EDITOR_HEIGHT = 480;

function ToolbarIcon({ action }: { action: MarkdownAction }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    'aria-hidden': true as const,
  };
  switch (action) {
    case 'heading':
      return (
        <svg {...common}>
          <path d="M3 3v10M13 3v10M3 8h10" />
        </svg>
      );
    case 'bold':
      return (
        <svg {...common}>
          <path d="M5 3h4.2a2.4 2.4 0 0 1 0 4.8H5zm0 4.8h4.8A2.6 2.6 0 0 1 9.8 13H5z" />
        </svg>
      );
    case 'italic':
      return (
        <svg {...common}>
          <path d="M7 3h6M3 13h6M9.5 3 6.5 13" />
        </svg>
      );
    case 'strike':
      return (
        <svg {...common}>
          <path d="M4 5.2C4.4 3.8 5.8 3 8 3c2.4 0 3.8 1.1 3.8 2.6 0 1.2-.8 2-2.4 2.4M3 8h10M5.2 10.6C5.6 12.2 6.8 13 8.2 13c2.2 0 3.6-1 3.6-2.6" />
        </svg>
      );
    case 'quote':
      return (
        <svg {...common}>
          <path d="M4 11c0-2.4 1.2-4 3.2-4.8L6.4 4C4.2 5 3 7.2 3 10v2h3.2V11zm6.2 0c0-2.4 1.2-4 3.2-4.8L12.6 4C10.4 5 9.2 7.2 9.2 10v2H12.4V11z" />
        </svg>
      );
    case 'code':
      return (
        <svg {...common}>
          <path d="m5.5 4.5-3 3.5 3 3.5M10.5 4.5l3 3.5-3 3.5" />
        </svg>
      );
    case 'codeblock':
      return (
        <svg {...common}>
          <rect x="2.5" y="3" width="11" height="10" rx="1" />
          <path d="m6 6.5-1.6 1.5L6 9.5M10 6.5l1.6 1.5L10 9.5" />
        </svg>
      );
    case 'link':
      return (
        <svg {...common}>
          <path d="M6.6 9.4 9.4 6.6M7.2 11.2l-1 1a2.4 2.4 0 0 1-3.4-3.4l1-1M8.8 4.8l1-1a2.4 2.4 0 1 1 3.4 3.4l-1 1" />
        </svg>
      );
    case 'ul':
      return (
        <svg {...common}>
          <path d="M6 4h7M6 8h7M6 12h7" />
          <circle cx="3.2" cy="4" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="3.2" cy="8" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="3.2" cy="12" r="0.8" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'ol':
      return (
        <svg {...common}>
          <path d="M6.5 4H13M6.5 8H13M6.5 12H13M3 3.4h1.2V6M2.8 8h1.8M2.8 11.2c.8 0 1.5.4 1.5 1s-.6.8-1.4 1.2H4.6" />
        </svg>
      );
    case 'task':
      return (
        <svg {...common}>
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="0.6" />
          <path d="m3.4 4.8 1 1 1.8-2" />
          <path d="M9 5h4.5M9 11h4.5" />
          <rect x="2.5" y="9" width="4.5" height="4.5" rx="0.6" />
        </svg>
      );
  }
}

function growTextarea(textarea: HTMLTextAreaElement): void {
  textarea.style.height = 'auto';
  const next = Math.min(textarea.scrollHeight, MAX_EDITOR_HEIGHT);
  textarea.style.height = `${String(next)}px`;
  textarea.style.overflowY = textarea.scrollHeight > MAX_EDITOR_HEIGHT ? 'auto' : 'hidden';
}

function formSubmitBlocked(form: HTMLFormElement): boolean {
  const submit = [...form.querySelectorAll('button, input')].find((element) => {
    if (element instanceof HTMLButtonElement) return element.type === 'submit';
    return element instanceof HTMLInputElement && element.type === 'submit';
  });
  if (submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement) {
    return submit.disabled;
  }
  return false;
}

function applyUndoableEdit(
  textarea: HTMLTextAreaElement,
  current: string,
  edit: MarkdownEdit,
  onChange: (value: string) => void,
): void {
  const diff = diffReplacement(current, edit.value);
  textarea.focus();
  textarea.setSelectionRange(diff.start, diff.end);
  let applied = false;
  try {
    // insertText/delete keep the browser undo stack; assigning value would wipe it.
    applied =
      diff.replacement === '' && diff.start !== diff.end
        ? document.execCommand('delete')
        : document.execCommand('insertText', false, diff.replacement);
  } catch {
    applied = false;
  }
  if (!applied) onChange(edit.value);
  textarea.setSelectionRange(edit.selection.start, edit.selection.end);
}

export default function MarkdownEditor({
  id,
  value,
  onChange,
  rows = 4,
  placeholder,
  disabled = false,
  required = false,
  autoFocus = false,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  autoFocus?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingSelection = useRef<MarkdownSelection | null>(null);
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const pendingValidate = useRef(false);
  const previewId = useId();
  const writeTabId = useId();
  const previewTabId = useId();

  useEffect(() => {
    const pending = pendingSelection.current;
    const textarea = textareaRef.current;
    if (textarea === null) return;
    growTextarea(textarea);
    if (pending !== null) {
      textarea.focus();
      textarea.setSelectionRange(pending.start, pending.end);
      pendingSelection.current = null;
    }
    if (mode === 'write' && pendingValidate.current) {
      pendingValidate.current = false;
      textarea.focus();
      textarea.reportValidity();
    }
  }, [value, mode]);

  useEffect(() => {
    const form = textareaRef.current?.form;
    if (form === null || form === undefined) return;
    const onSubmit = (event: Event) => {
      if (!required || value.trim() !== '') return;
      event.preventDefault();
      event.stopPropagation();
      pendingValidate.current = true;
      setMode('write');
    };
    form.addEventListener('submit', onSubmit, true);
    return () => form.removeEventListener('submit', onSubmit, true);
  }, [required, value]);

  function applyEdit(edit: MarkdownEdit) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    pendingSelection.current = edit.selection;
    applyUndoableEdit(textarea, value, edit, onChange);
  }

  function apply(action: MarkdownAction) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    applyEdit(
      applyMarkdownAction(
        value,
        { start: textarea.selectionStart, end: textarea.selectionEnd },
        action,
      ),
    );
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    const selection = { start: textarea.selectionStart, end: textarea.selectionEnd };

    if ((event.metaKey || event.ctrlKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault();
        apply('bold');
        return;
      }
      if (key === 'i') {
        event.preventDefault();
        apply('italic');
        return;
      }
      if (key === 'k') {
        event.preventDefault();
        event.stopPropagation();
        apply('link');
        return;
      }
      if (key === 'e') {
        event.preventDefault();
        apply('code');
        return;
      }
      if (key === 'enter') {
        const form = textarea.form;
        if (form !== null) {
          event.preventDefault();
          if (!event.repeat && !formSubmitBlocked(form)) form.requestSubmit();
        }
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const continued = continueMarkdownBlock(value, selection);
      if (continued !== null) {
        event.preventDefault();
        applyEdit(continued);
      }
      return;
    }

    if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const indented = indentMarkdownList(value, selection, event.shiftKey);
      if (indented !== null) {
        event.preventDefault();
        applyEdit(indented);
      }
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    const pasted = event.clipboardData.getData('text/plain');
    const linked = pasteUrlOverSelection(
      value,
      { start: textarea.selectionStart, end: textarea.selectionEnd },
      pasted,
    );
    if (linked === null) return;
    event.preventDefault();
    applyEdit(linked);
  }

  return (
    <div className="md-editor">
      <div className="md-editor-toolbar">
        <div className="md-editor-tabs" role="tablist" aria-label="Markdown editor">
          <button
            type="button"
            role="tab"
            id={writeTabId}
            className={mode === 'write' ? 'md-editor-tab is-active' : 'md-editor-tab'}
            aria-selected={mode === 'write'}
            aria-controls={id}
            disabled={disabled}
            onClick={() => setMode('write')}
          >
            Write
          </button>
          <button
            type="button"
            role="tab"
            id={previewTabId}
            className={mode === 'preview' ? 'md-editor-tab is-active' : 'md-editor-tab'}
            aria-selected={mode === 'preview'}
            aria-controls={previewId}
            disabled={disabled}
            onClick={() => setMode('preview')}
          >
            Preview
          </button>
        </div>
        {mode === 'write' && (
          <div className="md-editor-actions" role="toolbar" aria-label="Markdown formatting">
            {TOOLBAR.map((item) => (
              <button
                key={item.action}
                type="button"
                className="md-editor-action"
                title={item.label}
                aria-label={item.label}
                disabled={disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => apply(item.action)}
              >
                <ToolbarIcon action={item.action} />
              </button>
            ))}
            <span className="md-editor-attach-slot" aria-hidden="true" />
          </div>
        )}
      </div>

      <textarea
        ref={textareaRef}
        id={id}
        data-markdown-editor=""
        rows={rows}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        required={required && mode === 'write'}
        autoFocus={autoFocus}
        tabIndex={mode === 'write' ? undefined : -1}
        aria-hidden={mode !== 'write'}
        className={mode === 'write' ? undefined : 'md-editor-textarea-previewing'}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />

      {mode === 'preview' && (
        <div className="md-editor-preview" id={previewId} role="tabpanel" aria-labelledby={previewTabId}>
          {value.trim() === '' ? (
            <p className="md-editor-preview-empty">Nothing to preview.</p>
          ) : (
            <Markdown>{value}</Markdown>
          )}
        </div>
      )}
    </div>
  );
}
