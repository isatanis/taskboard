import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_FILE_ACCEPT,
  attachmentIdFromUrl,
  attachmentMarkdown,
  escapeMarkdownLabel,
  formatByteSize,
  insertAtIndex,
  pastePrefersText,
  replaceEditorSnippet,
  replacementCaret,
  shiftSelectionAfterReplace,
} from '../../src/web/lib/attachments.js';

describe('attachment markdown', () => {
  it('inserts an image with an escaped file name', () => {
    expect(
      attachmentMarkdown({
        id: 4,
        filename: 'shot [1].png',
        contentType: 'image/png',
        byteSize: 12,
      }),
    ).toBe('![shot \\[1\\].png](/api/v1/attachments/4)');
  });

  it('inserts other files as a link with name and size', () => {
    expect(
      attachmentMarkdown({
        id: 9,
        filename: 'notes.txt',
        contentType: 'text/plain',
        byteSize: 2048,
      }),
    ).toBe('[notes.txt (2.0 KB)](/api/v1/attachments/9)');
  });

  it('escapes brackets and backslashes in labels', () => {
    expect(escapeMarkdownLabel('a\\b]c')).toBe('a\\\\b\\]c');
  });
});

describe('attachment helpers', () => {
  it('lists exact image types in the file picker accept list', () => {
    expect(ATTACHMENT_FILE_ACCEPT.split(',')).toEqual(
      expect.arrayContaining(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    );
    expect(ATTACHMENT_FILE_ACCEPT).not.toContain('image/*');
    expect(ATTACHMENT_FILE_ACCEPT).not.toContain('image/heic');
  });

  it('parses attachment URLs and formats sizes', () => {
    expect(attachmentIdFromUrl('/api/v1/attachments/12')).toBe(12);
    expect(attachmentIdFromUrl('/api/v1/attachments/0')).toBeNull();
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(10 * 1024 * 1024)).toBe('10 MB');
  });

  it('prefers pasted text when the clipboard also carries a file', () => {
    const data = {
      getData: (type: string) => (type === 'text/plain' ? 'hello from Word' : ''),
    } as DataTransfer;
    expect(pastePrefersText(data)).toBe(true);
    const imageOnly = {
      getData: () => '',
    } as unknown as DataTransfer;
    expect(pastePrefersText(imageOnly)).toBe(false);
  });
});

describe('multi-file editor text', () => {
  it('keeps every completed upload when the next file is inserted from the latest text', () => {
    const firstPlaceholder = '![Uploading a.txt…](upload:1)';
    const secondPlaceholder = '![Uploading b.txt…](upload:2)';
    let value = insertAtIndex('', 0, firstPlaceholder);
    value = replaceEditorSnippet(value, firstPlaceholder, '[a.txt (5 B)](/api/v1/attachments/1)');
    value = insertAtIndex(value, value.length, secondPlaceholder);
    value = replaceEditorSnippet(value, secondPlaceholder, '[b.txt (5 B)](/api/v1/attachments/2)');
    expect(value).toBe(
      '[a.txt (5 B)](/api/v1/attachments/1)[b.txt (5 B)](/api/v1/attachments/2)',
    );
    expect(value).not.toContain('Uploading');
  });

  it('inserts at the selection end so a failed upload can restore the typed text', () => {
    const original = 'keep this selected text';
    const placeholder = '![Uploading bad.exe…](upload:x)';
    const inserted = insertAtIndex(original, 'keep this selected text'.length, placeholder);
    expect(inserted).toBe(`${original}${placeholder}`);
    expect(replaceEditorSnippet(inserted, placeholder, '')).toBe(original);
    expect(replacementCaret(inserted, placeholder, '')).toBe(original.length);
  });

  it('keeps the caret after text typed past a placeholder when the upload finishes', () => {
    const placeholder = '![Uploading slow.txt…](upload:k)';
    const inserted = '[slow.txt (5 B)](/api/v1/attachments/1)';
    const typed = ' the quick brown fox jumps over the lazy dog';
    const current = `${placeholder}${typed}`;
    const caret = current.length;
    expect(shiftSelectionAfterReplace({ start: caret, end: caret }, 0, placeholder.length, inserted.length)).toEqual({
      start: inserted.length + typed.length,
      end: inserted.length + typed.length,
    });
  });
});
