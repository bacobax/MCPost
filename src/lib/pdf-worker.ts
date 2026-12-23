/**
 * Reads the text of one PDF, in a thread of its own (started by ./pdf-text.ts, one per file).
 * ./pdf-text.ts also imports it, so that a deploy tool sees this file and its parser: it does nothing
 * unless started with a job.
 *
 * Keep this file self-contained: Node runs it as it is, `.ts` in development, so no relative imports
 * and only TypeScript that can be stripped.
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { definePDFJSModule, getDocumentProxy } from 'unpdf';

export interface PdfJob {
  bytes: Uint8Array;
  fromPage: number;
  maxChars: number;
  /** Most pages looked at in one go. */
  maxPages: number;
}

export type PdfAnswer =
  | { text: string; pages: number; nextPage: number | null; truncated: boolean }
  | { error: 'password_protected' | 'no_text' | 'not_readable_here' };

async function read({ bytes, fromPage, maxChars, maxPages }: PdfJob): Promise<PdfAnswer> {
  // The parser is loaded on first use. Named here, in our own code, so that a file tracer follows it.
  definePDFJSModule(() => import('unpdf/pdfjs'));
  // Text only: no system fonts, no font faces, and nothing but errors on the console.
  const pdf = await getDocumentProxy(bytes, { verbosity: 0, useSystemFonts: false, disableFontFace: true });
  const found: string[] = [];
  let length = 0;
  let truncated = false;
  let nextPage: number | null = null;
  let anyText = false;
  for (let number = fromPage; number <= pdf.numPages; number++) {
    if (number - fromPage >= maxPages) {
      nextPage = number;
      break;
    }
    const page = await pdf.getPage(number);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
      .join('')
      .trim();
    page.cleanup();
    // A page without text is named, so that a typed cover over scanned annexes doesn't pass for the whole file.
    const marked = text ? `[page ${number}]\n${text}` : `[page ${number}: no text, possibly a scan]`;
    // Whole pages only, except when the first one is too long by itself.
    if (found.length > 0 && length + marked.length > maxChars) {
      nextPage = number;
      break;
    }
    anyText ||= text !== '';
    found.push(marked.slice(0, maxChars));
    length += marked.length;
    if (marked.length > maxChars) {
      truncated = true;
      nextPage = number < pdf.numPages ? number + 1 : null;
      break;
    }
  }
  // Nothing on any page: most likely a scan.
  if (!anyText && fromPage === 1 && nextPage === null) return { error: 'no_text' };
  return { text: found.join('\n\n'), pages: pdf.numPages, nextPage, truncated };
}

async function answer(port: MessagePort, job: PdfJob): Promise<void> {
  // Says the imports loaded, so a missing file is not mistaken for a bad PDF.
  port.postMessage('started');
  try {
    port.postMessage(await read(job));
  } catch (err) {
    // The parser's own words can quote the file: only a fixed code leaves this thread.
    const locked = (err as { name?: unknown } | null)?.name === 'PasswordException';
    port.postMessage({ error: locked ? 'password_protected' : 'not_readable_here' } satisfies PdfAnswer);
  }
}

// The mark, not just "is this a thread": the importer may itself be running in one.
const job = (workerData as { pdfJob?: PdfJob } | null)?.pdfJob;
if (parentPort && job) void answer(parentPort, job);
