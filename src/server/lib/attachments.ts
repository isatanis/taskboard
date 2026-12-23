import { ApiError } from './errors.js';

export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_MAX_FILES_PER_ISSUE = 20;
export const ATTACHMENT_MAX_FILENAME_LENGTH = 255;
export const ATTACHMENT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Multipart framing around a 10 MiB file; the raw file itself is still capped at 10 MiB. */
export const ATTACHMENT_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
export const ATTACHMENT_MAX_BODY_BYTES =
  ATTACHMENT_MAX_BYTES + ATTACHMENT_MULTIPART_OVERHEAD_BYTES;

export const ATTACHMENT_TOO_LARGE_MESSAGE = 'File is larger than 10 MB';
export const ATTACHMENT_TOO_MANY_MESSAGE = 'An issue can have at most 20 files';
export const ATTACHMENT_TYPE_MESSAGE = 'This file type is not allowed';
export const ATTACHMENT_MISMATCH_MESSAGE = 'File content does not match its type';
export const ATTACHMENT_EMPTY_MESSAGE = 'File is empty';
export const ATTACHMENT_SVG_MESSAGE = 'SVG files are not allowed';
export const ATTACHMENT_HTML_MESSAGE = 'HTML files are not allowed';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87_MAGIC = Buffer.from('GIF87a');
const GIF89_MAGIC = Buffer.from('GIF89a');
const PDF_MAGIC = Buffer.from('%PDF-');

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const EXT_FOR_BINARY: Record<string, readonly string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'application/pdf': ['pdf'],
};

const TEXT_EXTENSIONS: Record<string, true> = {
  md: true,
  markdown: true,
  txt: true,
  csv: true,
  json: true,
  log: true,
};

export interface ClassifiedAttachment {
  contentType: string;
  inline: boolean;
}

export function filenameExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function assertSafeFilename(filename: string): string {
  if (filename.includes('\0')) {
    throw new ApiError(400, 'File name is not allowed');
  }
  const trimmed = filename.trim();
  if (trimmed.length === 0) {
    throw new ApiError(400, 'File name is required');
  }
  if (trimmed.length > ATTACHMENT_MAX_FILENAME_LENGTH) {
    throw new ApiError(400, 'File name is too long');
  }
  return trimmed;
}

function startsWith(bytes: Buffer, magic: Buffer): boolean {
  return bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);
}

function detectBinaryType(bytes: Buffer): string | null {
  if (startsWith(bytes, PNG_MAGIC)) return 'image/png';
  if (startsWith(bytes, JPEG_MAGIC)) return 'image/jpeg';
  if (startsWith(bytes, GIF87_MAGIC) || startsWith(bytes, GIF89_MAGIC)) return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).equals(Buffer.from('RIFF')) &&
    bytes.subarray(8, 12).equals(Buffer.from('WEBP'))
  ) {
    return 'image/webp';
  }
  if (startsWith(bytes, PDF_MAGIC)) return 'application/pdf';
  return null;
}

function isUtf8WithoutNul(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function classifyAttachment(filename: string, bytes: Buffer): ClassifiedAttachment {
  if (bytes.length === 0) throw new ApiError(400, ATTACHMENT_EMPTY_MESSAGE);
  if (bytes.length > ATTACHMENT_MAX_BYTES) throw new ApiError(413, ATTACHMENT_TOO_LARGE_MESSAGE);

  const ext = filenameExtension(filename);
  if (ext === 'svg' || ext === 'svgz') throw new ApiError(400, ATTACHMENT_SVG_MESSAGE);
  if (ext === 'html' || ext === 'htm' || ext === 'xhtml') {
    throw new ApiError(400, ATTACHMENT_HTML_MESSAGE);
  }

  const binaryType = detectBinaryType(bytes);
  if (binaryType) {
    const allowed = EXT_FOR_BINARY[binaryType] ?? [];
    if (!allowed.includes(ext)) throw new ApiError(400, ATTACHMENT_MISMATCH_MESSAGE);
    return { contentType: binaryType, inline: IMAGE_TYPES.has(binaryType) };
  }

  if (TEXT_EXTENSIONS[ext]) {
    if (!isUtf8WithoutNul(bytes)) throw new ApiError(400, ATTACHMENT_MISMATCH_MESSAGE);
    return { contentType: 'text/plain', inline: false };
  }

  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf'].includes(ext)) {
    throw new ApiError(400, ATTACHMENT_MISMATCH_MESSAGE);
  }

  throw new ApiError(400, ATTACHMENT_TYPE_MESSAGE);
}

export function isInlineImageType(contentType: string): boolean {
  return IMAGE_TYPES.has(contentType);
}

export function downloadContentType(contentType: string): string {
  if (IMAGE_TYPES.has(contentType) || contentType === 'application/pdf') return contentType;
  return 'text/plain';
}

export function downloadDisposition(contentType: string): 'inline' | 'attachment' {
  return isInlineImageType(contentType) ? 'inline' : 'attachment';
}

function asciiFallbackFilename(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const cleaned = base
    .replace(/[\r\n"]/g, '_')
    .replace(/[\\]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/_+/g, '_')
    .trim();
  return cleaned.length > 0 ? cleaned : 'download';
}

function encodeRfc5987(filename: string): string {
  return encodeURIComponent(filename).replace(/['()*]/g, (char) => {
    return `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

export function contentDispositionHeader(
  filename: string,
  disposition: 'inline' | 'attachment',
): string {
  const fallback = asciiFallbackFilename(filename);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

export const ATTACHMENT_DOWNLOAD_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

export const ATTACHMENT_NOT_TEXT_MESSAGE =
  'This file is not text. Images and PDFs are not returned as bytes; download the file instead.';

export function isTextAttachmentType(contentType: string): boolean {
  return contentType === 'text/plain';
}

/**
 * UTF-8 page of a text attachment. `offset` is a byte index and must land
 * on a character boundary; `limit` is a maximum byte count. The returned
 * slice never splits a multi-byte sequence.
 */
export function sliceUtf8Page(
  bytes: Buffer,
  offset: number,
  limit: number,
): { text: string; nextOffset: number | null; done: boolean } {
  if (offset > bytes.length) {
    throw new ApiError(400, 'Offset is past the end of the file');
  }
  if (offset > 0 && offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) {
    throw new ApiError(400, 'Offset is not a UTF-8 character boundary');
  }
  let end = Math.min(bytes.length, offset + limit);
  while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end === offset && offset < bytes.length) {
    throw new ApiError(400, 'Page size is too small for the next character');
  }
  const text = bytes.subarray(offset, end).toString('utf8');
  const done = end >= bytes.length;
  return { text, nextOffset: done ? null : end, done };
}
