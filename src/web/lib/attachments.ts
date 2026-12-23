import type { IssueAttachmentResponse } from '../../shared/contracts.js';

/** Exact image MIME types so iOS converts HEIC photos to JPEG. */
export const ATTACHMENT_FILE_ACCEPT = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.json',
  '.log',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
].join(',');

export const ISSUE_ATTACHMENTS_CHANGED_EVENT = 'taskboard:issue-attachments-changed';

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function attachmentUrl(id: number): string {
  return `/api/v1/attachments/${String(id)}`;
}

export function attachmentIdFromUrl(url: string): number | null {
  const match = /^\/api\/v1\/attachments\/(\d+)$/.exec(url);
  if (match === null) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function isInlineImageType(contentType: string): boolean {
  return INLINE_IMAGE_TYPES.has(contentType);
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : String(Math.round(kb))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : String(Math.round(mb))} MB`;
}

export function escapeMarkdownLabel(name: string): string {
  return name.replace(/\r\n|\r|\n/g, ' ').replace(/[\\[\]]/g, '\\$&');
}

export function attachmentMarkdown(
  file: Pick<IssueAttachmentResponse, 'id' | 'filename' | 'contentType' | 'byteSize'>,
): string {
  const label = escapeMarkdownLabel(file.filename);
  const url = attachmentUrl(file.id);
  if (isInlineImageType(file.contentType)) return `![${label}](${url})`;
  return `[${label} (${formatByteSize(file.byteSize)})](${url})`;
}

export function clipboardFiles(data: DataTransfer | null): File[] {
  if (data === null) return [];
  if (data.files.length > 0) return [...data.files];
  const files: File[] = [];
  for (const item of data.items) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file !== null) files.push(file);
  }
  return files;
}

export function pastePrefersText(data: DataTransfer | null): boolean {
  if (data === null) return true;
  return data.getData('text/plain') !== '';
}

export function dispatchIssueAttachmentsChanged(issueId: number): void {
  window.dispatchEvent(
    new CustomEvent(ISSUE_ATTACHMENTS_CHANGED_EVENT, { detail: { issueId } }),
  );
}

export function issueAttachmentUploadPath(issueId: number, filename: string): string {
  return `/api/v1/issues/${String(issueId)}/attachments?filename=${encodeURIComponent(filename)}`;
}

export function draftAttachmentUploadPath(filename: string): string {
  return `/api/v1/attachments?filename=${encodeURIComponent(filename)}`;
}

export function insertAtIndex(value: string, index: number, insertion: string): string {
  const at = Math.max(0, Math.min(index, value.length));
  return `${value.slice(0, at)}${insertion}${value.slice(at)}`;
}

export function replaceEditorSnippet(current: string, from: string, to: string): string {
  if (!current.includes(from)) {
    if (to === '') return current;
    return current === '' ? to : `${current}\n${to}`;
  }
  return current.split(from).join(to);
}

export function replacementCaret(current: string, from: string, to: string): number {
  const index = current.indexOf(from);
  if (index === -1) {
    if (to === '') return current.length;
    return (current === '' ? to : `${current}\n${to}`).length;
  }
  return index + to.length;
}

export function shiftSelectionAfterReplace(
  selection: { start: number; end: number },
  index: number,
  fromLength: number,
  toLength: number,
): { start: number; end: number } {
  const delta = toLength - fromLength;
  const fromEnd = index + fromLength;
  const shift = (position: number): number => {
    if (position <= index) return position;
    if (position >= fromEnd) return position + delta;
    return index + toLength;
  };
  const start = shift(selection.start);
  const end = shift(selection.end);
  return start <= end ? { start, end } : { start: end, end: start };
}
