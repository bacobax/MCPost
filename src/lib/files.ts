/**
 * Names and types of attached files — SPEC §5.2. Both can come from an email, so they are reduced to
 * something that can't add a header line or name a path.
 */

export const MAX_DRAFT_FILES = 20;
/** All the files of one draft together. Providers refuse much more once it is base64. */
export const MAX_DRAFT_BYTES = 10 * 1024 * 1024;

export interface NewFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

export function safeName(name: string | null): string {
  // eslint-disable-next-line no-control-regex
  const clean = (name ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\\/]/g, '_').trim();
  return clean.slice(-200) || 'attachment';
}

const TYPE = /^[a-z0-9][\w.+-]{0,60}\/[a-z0-9][\w.+-]{0,100}$/i;
export const safeType = (type: string | null | undefined): string => (type && TYPE.test(type) ? type.toLowerCase() : 'application/octet-stream');

const BY_EXTENSION: Record<string, string> = { csv: 'text/csv', md: 'text/markdown', ics: 'text/calendar', html: 'text/html', json: 'application/json' };
/** The type of a file written as text, from its name. */
export const textType = (filename: string): string => BY_EXTENSION[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'text/plain';

const BY_EXTENSION_BINARY: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
};
/** The type of a file of any kind, from its name. */
export function typeByName(filename: string): string {
  const extension = filename.split('.').pop()?.toLowerCase() ?? '';
  return BY_EXTENSION_BINARY[extension] ?? BY_EXTENSION[extension] ?? 'application/octet-stream';
}

/** A download header that names any file: an ASCII fallback plus the real name (RFC 6266). */
export function attachmentHeader(filename: string): string {
  const ascii = safeName(filename).replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(safeName(filename)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
