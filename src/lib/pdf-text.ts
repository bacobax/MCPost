/**
 * The text of a PDF — SPEC §4.4, §8. Anyone can email a PDF built to hang or exhaust a parser, so each
 * one is read in a thread that is ended when it takes too long or too much memory.
 */
import { Worker } from 'node:worker_threads';
// Loaded here only so that bundlers and file tracers ship it: it does nothing without a job.
import './pdf-worker.js';
import type { PdfAnswer, PdfJob } from './pdf-worker.js';

export type { PdfAnswer };

export interface PdfLimits {
  /** Waiting for a free slot counts too. */
  timeoutMs: number;
  /** How much the process may grow while reading. The heap limit of a thread doesn't cover buffers. */
  memoryBytes: number;
}
export const PDF_LIMITS: PdfLimits = { timeoutMs: 15_000, memoryBytes: 384 * 1024 * 1024 };

const MAX_PAGES = 200;
const MAX_AT_ONCE = 2;
const HEAP_MB = 256;

/** Written out in full so that a deploy tool can see the file and ship it. */
const WORKER = import.meta.url.endsWith('.ts') ? new URL('./pdf-worker.ts', import.meta.url) : new URL('./pdf-worker.js', import.meta.url);

/** Readers running now, and those waiting for one to finish. */
let running = 0;
const waiting: Array<() => void> = [];

function slot(ms: number): Promise<boolean> {
  if (running < MAX_AT_ONCE) {
    running++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const take = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(take), 1);
      resolve(false);
    }, ms);
    waiting.push(take);
  });
}

function release(): void {
  const next = waiting.shift();
  // The slot passes straight to the next in line.
  if (next) next();
  else running--;
}

export interface PdfRequest {
  fromPage: number;
  maxChars: number;
}

/** `onBroken` hears of a reader that could not start: a fault of the server, not of the file. */
export async function readPdf(
  data: Buffer,
  { fromPage, maxChars }: PdfRequest,
  onBroken: (err: Error) => void = () => {},
  limits: PdfLimits = PDF_LIMITS,
): Promise<PdfAnswer> {
  const unreadable: PdfAnswer = { error: 'not_readable_here' };
  const deadline = Date.now() + limits.timeoutMs;
  if (!(await slot(limits.timeoutMs))) return unreadable;

  let worker: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  let watch: NodeJS.Timeout | undefined;
  try {
    // A copy of its own: a Buffer can share its memory with unrelated data.
    const bytes = new Uint8Array(data.length);
    bytes.set(data);
    const job: PdfJob = { bytes, fromPage, maxChars, maxPages: MAX_PAGES };
    const before = process.memoryUsage.rss();
    return await new Promise<PdfAnswer>((resolve) => {
      let started = false;
      worker = new Worker(WORKER, {
        workerData: { pdfJob: job },
        transferList: [bytes.buffer],
        // The parser needs no secrets, none of this process's flags, and its output is not logged.
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
      });
      worker.stdout.resume();
      worker.stderr.resume();
      worker.on('message', (message: 'started' | PdfAnswer) => {
        if (message === 'started') started = true;
        else resolve(message);
      });
      worker.on('error', (err: Error) => {
        if (!started) onBroken(err);
        resolve(unreadable);
      });
      worker.on('exit', () => resolve(unreadable));
      timer = setTimeout(() => resolve(unreadable), Math.max(0, deadline - Date.now()));
      watch = setInterval(() => {
        if (process.memoryUsage.rss() - before > limits.memoryBytes) resolve(unreadable);
      }, 20);
    });
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    await worker?.terminate();
    release();
  }
}
