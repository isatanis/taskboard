import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import type { IssueAttachmentResponse } from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import {
  ATTACHMENT_FILE_ACCEPT,
  attachmentMarkdown,
  clipboardFiles,
  dispatchIssueAttachmentsChanged,
  draftAttachmentUploadPath,
  escapeMarkdownLabel,
  insertAtIndex,
  issueAttachmentUploadPath,
  pastePrefersText,
  replaceEditorSnippet,
  shiftSelectionAfterReplace,
} from '../lib/attachments.js';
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
import Markdown, { AttachmentIndexProvider } from './Markdown.js';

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

export type MarkdownUploadTarget =
  | { kind: 'issue'; issueId: number }
  | { kind: 'draft'; onUploaded?: (file: IssueAttachmentResponse) => void };

type UploadProgress = { key: string; name: string; loaded: number; total: number };

export default function MarkdownEditor({
  id,
  value,
  onChange,
  rows = 4,
  placeholder,
  disabled = false,
  required = false,
  autoFocus = false,
  upload,
  attachmentIds = null,
  onUploadingChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  autoFocus?: boolean;
  upload?: MarkdownUploadTarget;
  attachmentIds?: readonly number[] | null;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingSelection = useRef<MarkdownSelection | null>(null);
  const pendingSelectionFocus = useRef(true);
  const mountedRef = useRef(true);
  const uploadErrorsRef = useRef<string[]>([]);
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const pendingValidate = useRef(false);
  const previewId = useId();
  const writeTabId = useId();
  const previewTabId = useId();
  const valueRef = useRef(value);
  const propValueRef = useRef(value);
  const pendingLocalRef = useRef(false);
  if (value !== propValueRef.current) {
    propValueRef.current = value;
    if (!pendingLocalRef.current || value === valueRef.current) {
      valueRef.current = value;
      pendingLocalRef.current = false;
    }
  }
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onUploadingChangeRef = useRef(onUploadingChange);
  onUploadingChangeRef.current = onUploadingChange;
  const [uploads, setUploads] = useState<UploadProgress[]>([]);
  const [pendingUploads, setPendingUploads] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadedIds, setUploadedIds] = useState<number[]>([]);
  const uploading = pendingUploads > 0;
  const pendingUploadsRef = useRef(0);
  const uploadChain = useRef(Promise.resolve());
  const uploadCaretRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const pending = pendingSelection.current;
    const textarea = textareaRef.current;
    if (textarea === null) return;
    growTextarea(textarea);
    if (pending !== null) {
      if (pendingSelectionFocus.current) textarea.focus();
      textarea.setSelectionRange(pending.start, pending.end);
      pendingSelection.current = null;
      pendingSelectionFocus.current = true;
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
      if (uploading) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!required || value.trim() !== '') return;
      event.preventDefault();
      event.stopPropagation();
      pendingValidate.current = true;
      setMode('write');
    };
    form.addEventListener('submit', onSubmit, true);
    return () => form.removeEventListener('submit', onSubmit, true);
  }, [required, value, uploading]);

  useEffect(() => {
    onUploadingChangeRef.current?.(uploading);
  }, [uploading]);

  useEffect(() => {
    return () => onUploadingChangeRef.current?.(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function applyEdit(edit: MarkdownEdit) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    pendingSelection.current = edit.selection;
    pendingSelectionFocus.current = true;
    applyUndoableEdit(textarea, valueRef.current, edit, (next) => {
      pendingLocalRef.current = true;
      valueRef.current = next;
      onChange(next);
    });
  }

  function apply(action: MarkdownAction) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    applyEdit(
      applyMarkdownAction(
        valueRef.current,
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
      const continued = continueMarkdownBlock(valueRef.current, selection);
      if (continued !== null) {
        event.preventDefault();
        applyEdit(continued);
      }
      return;
    }

    if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const indented = indentMarkdownList(valueRef.current, selection, event.shiftKey);
      if (indented !== null) {
        event.preventDefault();
        applyEdit(indented);
      }
    }
  }

  function emitValue(next: string, caret?: number): void {
    pendingLocalRef.current = true;
    valueRef.current = next;
    if (caret !== undefined) {
      pendingSelection.current = { start: caret, end: caret };
      pendingSelectionFocus.current = true;
      uploadCaretRef.current = caret;
      const textarea = textareaRef.current;
      if (textarea !== null) {
        try {
          textarea.setSelectionRange(caret, caret);
        } catch {
          // The controlled value may still be the previous text until React commits.
        }
      }
    }
    onChangeRef.current(next);
  }

  function replaceInValue(from: string, to: string): void {
    if (!mountedRef.current) return;
    const current = valueRef.current;
    const next = replaceEditorSnippet(current, from, to);
    const textarea = textareaRef.current;
    const index = current.indexOf(from);
    const selection =
      textarea === null
        ? { start: next.length, end: next.length }
        : { start: textarea.selectionStart, end: textarea.selectionEnd };
    const shifted =
      index === -1
        ? selection
        : shiftSelectionAfterReplace(selection, index, from.length, to.length);
    pendingLocalRef.current = true;
    valueRef.current = next;
    pendingSelection.current = shifted;
    pendingSelectionFocus.current = false;
    if (uploadCaretRef.current !== null && index !== -1) {
      uploadCaretRef.current = shiftSelectionAfterReplace(
        { start: uploadCaretRef.current, end: uploadCaretRef.current },
        index,
        from.length,
        to.length,
      ).start;
    }
    onChangeRef.current(next);
  }

  async function uploadOne(file: File): Promise<void> {
    if (upload === undefined || !mountedRef.current) return;
    const key = `${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
    const placeholder = `![Uploading ${escapeMarkdownLabel(file.name)}…](upload:${key})`;
    const textarea = textareaRef.current;
    const current = valueRef.current;
    const insertAt =
      uploadCaretRef.current ??
      pendingSelection.current?.end ??
      (textarea !== null ? textarea.selectionEnd : current.length);
    const next = insertAtIndex(current, insertAt, placeholder);
    emitValue(next, insertAt + placeholder.length);
    setUploads((currentUploads) => [
      ...currentUploads,
      { key, name: file.name, loaded: 0, total: file.size },
    ]);
    const path =
      upload.kind === 'issue'
        ? issueAttachmentUploadPath(upload.issueId, file.name)
        : draftAttachmentUploadPath(file.name);
    try {
      const stored = await api<IssueAttachmentResponse>(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
        },
        {
          onProgress: (progress) => {
            if (!mountedRef.current) return;
            setUploads((currentUploads) =>
              currentUploads.map((item) =>
                item.key === key
                  ? { ...item, loaded: progress.loaded, total: progress.total || file.size }
                  : item,
              ),
            );
          },
        },
      );
      if (upload.kind === 'issue') dispatchIssueAttachmentsChanged(upload.issueId);
      if (!mountedRef.current) return;
      replaceInValue(placeholder, attachmentMarkdown(stored));
      setUploadedIds((ids) => (ids.includes(stored.id) ? ids : [...ids, stored.id]));
      if (upload.kind === 'draft') upload.onUploaded?.(stored);
    } catch (err) {
      if (!mountedRef.current) return;
      replaceInValue(placeholder, '');
      uploadErrorsRef.current = [
        ...uploadErrorsRef.current,
        `${file.name}: ${errorMessage(err)}`,
      ];
      setUploadError(uploadErrorsRef.current.join(' '));
    } finally {
      if (mountedRef.current) {
        setUploads((currentUploads) => currentUploads.filter((item) => item.key !== key));
      }
    }
  }

  function uploadFiles(files: readonly File[]): void {
    if (upload === undefined || disabled || files.length === 0) return;
    if (pendingUploadsRef.current === 0) {
      uploadErrorsRef.current = [];
      setUploadError(null);
    }
    pendingUploadsRef.current += files.length;
    setPendingUploads((count) => count + files.length);
    for (const file of files) {
      uploadChain.current = uploadChain.current
        .then(() => uploadOne(file))
        .finally(() => {
          pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
          if (!mountedRef.current) return;
          setPendingUploads((count) => {
            const next = Math.max(0, count - 1);
            if (next === 0) uploadCaretRef.current = null;
            return next;
          });
        });
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) return;
    if (upload !== undefined && !pastePrefersText(event.clipboardData)) {
      const files = clipboardFiles(event.clipboardData);
      if (files.length > 0) {
        event.preventDefault();
        uploadFiles(files);
        return;
      }
    }
    const pasted = event.clipboardData.getData('text/plain');
    const linked = pasteUrlOverSelection(
      valueRef.current,
      { start: textarea.selectionStart, end: textarea.selectionEnd },
      pasted,
    );
    if (linked === null) return;
    event.preventDefault();
    applyEdit(linked);
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (upload === undefined || disabled) return;
    if ([...event.dataTransfer.types].includes('Files')) event.preventDefault();
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    if (upload === undefined || disabled) return;
    const files = [...event.dataTransfer.files];
    if (files.length === 0) return;
    event.preventDefault();
    uploadFiles(files);
  }

  const previewIds =
    attachmentIds === null && uploadedIds.length === 0
      ? null
      : [...(attachmentIds ?? []), ...uploadedIds];

  return (
    <div className="md-editor" onDragOver={onDragOver} onDrop={onDrop}>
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
            {upload !== undefined && (
              <>
                <button
                  type="button"
                  className="md-editor-action"
                  title="Attach files"
                  aria-label="Attach files"
                  disabled={disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Attach
                </button>
                <input
                  ref={fileInputRef}
                  className="md-editor-file-input"
                  type="file"
                  accept={ATTACHMENT_FILE_ACCEPT}
                  multiple
                  disabled={disabled}
                  onChange={(event) => {
                    const files = event.target.files === null ? [] : [...event.target.files];
                    event.target.value = '';
                    uploadFiles(files);
                  }}
                />
              </>
            )}
          </div>
        )}
      </div>

      {uploads.length > 0 && (
        <ul className="md-editor-uploads" aria-live="polite">
          {uploads.map((item) => {
            const percent =
              item.total > 0 ? Math.min(100, Math.round((item.loaded / item.total) * 100)) : 0;
            return (
              <li key={item.key}>
                Uploading {item.name}… {String(percent)}%
              </li>
            );
          })}
        </ul>
      )}
      {uploadError !== null && (
        <p className="inline-error md-editor-upload-error" role="alert">
          {uploadError}
        </p>
      )}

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
        onChange={(event) => {
          pendingLocalRef.current = true;
          valueRef.current = event.target.value;
          uploadCaretRef.current = null;
          onChange(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />

      {mode === 'preview' && (
        <div className="md-editor-preview" id={previewId} role="tabpanel" aria-labelledby={previewTabId}>
          {value.trim() === '' ? (
            <p className="md-editor-preview-empty">Nothing to preview.</p>
          ) : previewIds === null ? (
            <Markdown>{value}</Markdown>
          ) : (
            <AttachmentIndexProvider ids={previewIds}>
              <Markdown>{value}</Markdown>
            </AttachmentIndexProvider>
          )}
        </div>
      )}
    </div>
  );
}
