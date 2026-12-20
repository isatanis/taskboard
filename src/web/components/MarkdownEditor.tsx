import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  applyMarkdownAction,
  type MarkdownAction,
  type MarkdownSelection,
} from '../lib/markdownEditor.js';
import Markdown from './Markdown.js';

const TOOLBAR: { action: MarkdownAction; label: string; title: string }[] = [
  { action: 'bold', label: 'B', title: 'Bold' },
  { action: 'italic', label: 'I', title: 'Italic' },
  { action: 'heading', label: 'H', title: 'Heading' },
  { action: 'link', label: 'Link', title: 'Insert link' },
  { action: 'code', label: '</>', title: 'Inline code' },
  { action: 'ul', label: '• List', title: 'Bulleted list' },
  { action: 'ol', label: '1. List', title: 'Numbered list' },
  { action: 'quote', label: 'Quote', title: 'Quote' },
  { action: 'codeblock', label: 'Block', title: 'Code block' },
];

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
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewId = useId();

  useEffect(() => {
    const pending = pendingSelection.current;
    const textarea = textareaRef.current;
    if (pending === null || textarea === null) return;
    textarea.focus();
    textarea.setSelectionRange(pending.start, pending.end);
    pendingSelection.current = null;
  }, [value]);

  function apply(action: MarkdownAction) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    const edit = applyMarkdownAction(
      value,
      { start: textarea.selectionStart, end: textarea.selectionEnd },
      action,
    );
    pendingSelection.current = edit.selection;
    onChange(edit.value);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'b') {
      event.preventDefault();
      apply('bold');
    } else if (key === 'i') {
      event.preventDefault();
      apply('italic');
    }
  }

  return (
    <div className="md-editor">
      <div className="md-editor-toolbar">
        <div className="md-editor-actions" role="toolbar" aria-label="Markdown formatting">
          {TOOLBAR.map((item) => (
            <button
              key={item.action}
              type="button"
              className={
                item.action === 'italic'
                  ? 'md-editor-action md-editor-action-italic'
                  : item.action === 'bold'
                    ? 'md-editor-action md-editor-action-bold'
                    : 'md-editor-action'
              }
              title={item.title}
              aria-label={item.title}
              disabled={disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => apply(item.action)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={previewOpen ? 'md-editor-mode is-active' : 'md-editor-mode'}
          aria-pressed={previewOpen}
          aria-controls={previewId}
          disabled={disabled}
          onClick={() => setPreviewOpen((open) => !open)}
        >
          Preview
        </button>
      </div>

      <textarea
        ref={textareaRef}
        id={id}
        rows={rows}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        required={required}
        autoFocus={autoFocus}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      />

      {previewOpen && (
        <div className="md-editor-preview" id={previewId}>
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
