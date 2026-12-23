import type { NewFile } from '../lib/files.js';
import { WithImage } from './untrusted.js';

/** What a model can be shown of an attachment — SPEC §8. Name, type and content all come from an email. */

const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Larger pictures are refused by the models that would receive them. */
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const TEXT_TYPE = /^(text\/.+|application\/(json|xml|csv|x-ndjson|yaml)|application\/.+\+(json|xml))$/;
const TEXT_NAME = /\.(txt|csv|tsv|md|json|xml|ics|vcf|log|ya?ml|eml)$/i;

export function readAttachment(where: { mailboxId: string; uid: number; index: number }, file: NewFile, maxChars: number) {
  const head = { ...where, filename: file.filename, contentType: file.contentType, size: file.data.length };
  if (IMAGES.has(file.contentType) && file.data.length <= MAX_IMAGE_BYTES) {
    return new WithImage(head, { data: file.data, mimeType: file.contentType });
  }
  const binary = file.data.subarray(0, 8000).includes(0);
  if (!binary && (TEXT_TYPE.test(file.contentType) || TEXT_NAME.test(file.filename))) {
    const text = file.data.toString('utf8');
    return { ...head, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }
  return { ...head, error: 'not_readable_here' };
}
