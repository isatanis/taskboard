import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/server/lib/errors.js';
import {
  ATTACHMENT_HTML_MESSAGE,
  ATTACHMENT_MISMATCH_MESSAGE,
  ATTACHMENT_SVG_MESSAGE,
  ATTACHMENT_TYPE_MESSAGE,
  classifyAttachment,
  contentDispositionHeader,
  downloadContentType,
  downloadDisposition,
  sliceUtf8Page,
} from '../../src/server/lib/attachments.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF = Buffer.from('GIF89a........');
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP'),
  Buffer.from('xxxx'),
]);
const PDF = Buffer.from('%PDF-1.4\n');

describe('classifyAttachment', () => {
  it('accepts the allowed image, PDF, and text types', () => {
    expect(classifyAttachment('a.png', PNG).contentType).toBe('image/png');
    expect(classifyAttachment('a.jpg', JPEG).contentType).toBe('image/jpeg');
    expect(classifyAttachment('a.jpeg', JPEG).contentType).toBe('image/jpeg');
    expect(classifyAttachment('a.gif', GIF).contentType).toBe('image/gif');
    expect(classifyAttachment('a.webp', WEBP).contentType).toBe('image/webp');
    expect(classifyAttachment('a.pdf', PDF).contentType).toBe('application/pdf');
    expect(classifyAttachment('notes.md', Buffer.from('# hi\n')).contentType).toBe('text/plain');
    expect(classifyAttachment('notes.markdown', Buffer.from('# hi\n')).contentType).toBe(
      'text/plain',
    );
    expect(classifyAttachment('notes.txt', Buffer.from('hello')).contentType).toBe('text/plain');
    expect(classifyAttachment('table.csv', Buffer.from('a,b\n1,2\n')).contentType).toBe(
      'text/plain',
    );
    expect(classifyAttachment('data.json', Buffer.from('{"ok":true}')).contentType).toBe(
      'text/plain',
    );
    expect(classifyAttachment('app.log', Buffer.from('started\n')).contentType).toBe('text/plain');
  });

  it('refuses SVG, HTML, and a renamed file whose content does not match', () => {
    expect(() => classifyAttachment('icon.svg', Buffer.from('<svg></svg>'))).toThrow(
      ATTACHMENT_SVG_MESSAGE,
    );
    expect(() => classifyAttachment('page.html', Buffer.from('<html></html>'))).toThrow(
      ATTACHMENT_HTML_MESSAGE,
    );
    expect(() => classifyAttachment('photo.png', JPEG)).toThrow(ATTACHMENT_MISMATCH_MESSAGE);
    expect(() => classifyAttachment('notes.txt', PNG)).toThrow(ATTACHMENT_MISMATCH_MESSAGE);
    expect(() => classifyAttachment('notes.txt', Buffer.from([0xff, 0xfe, 0x00]))).toThrow(
      ATTACHMENT_MISMATCH_MESSAGE,
    );
    expect(() => classifyAttachment('notes.exe', Buffer.from('hello'))).toThrow(
      ATTACHMENT_TYPE_MESSAGE,
    );
  });
});

describe('download headers', () => {
  it('serves only images inline and text types as text/plain downloads', () => {
    expect(downloadDisposition('image/png')).toBe('inline');
    expect(downloadDisposition('application/pdf')).toBe('attachment');
    expect(downloadDisposition('text/plain')).toBe('attachment');
    expect(downloadContentType('text/plain')).toBe('text/plain');
    expect(downloadContentType('application/pdf')).toBe('application/pdf');
  });

  it('encodes quotes, line breaks, path separators, and non-ASCII filenames', () => {
    const header = contentDispositionHeader('re"port\n/tmp/файл.txt', 'attachment');
    expect(header).toContain('filename="');
    expect(header).not.toMatch(/filename="[^"]*[\r\n]/);
    expect(header).toContain("filename*=UTF-8''");
    expect(header).toContain(encodeURIComponent('re"port\n/tmp/файл.txt'));
    expect(() => new Headers({ 'Content-Disposition': header })).not.toThrow();
  });
});

describe('sliceUtf8Page', () => {
  it('pages a text file without splitting a multi-byte character', () => {
    const bytes = Buffer.from('ab€c', 'utf8');
    const first = sliceUtf8Page(bytes, 0, 3);
    expect(first.text).toBe('ab');
    expect(first.done).toBe(false);
    expect(first.nextOffset).toBe(2);
    const second = sliceUtf8Page(bytes, first.nextOffset!, 8);
    expect(second.text).toBe('€c');
    expect(second.done).toBe(true);
    expect(second.nextOffset).toBeNull();
  });
});

describe('classifyAttachment errors', () => {
  it('throws ApiError so routes can return the message', () => {
    try {
      classifyAttachment('x.svg', Buffer.from('<svg/>'));
      throw new Error('expected refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
    }
  });
});
