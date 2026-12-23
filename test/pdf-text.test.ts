import { describe, expect, it } from 'vitest';
import { PDF_LIMITS, readPdf } from '../src/lib/pdf-text.js';
import { pdf, pdfBomb } from './pdf-files.js';

/** The PDF reader — SPEC §4.4: real parser, real threads, hand-made files. */

const read = (data: Buffer, fromPage = 1, maxChars = 1000) => readPdf(data, { fromPage, maxChars });

describe('readPdf', () => {
  it('gives the text page by page, and names the pages that have none', async () => {
    expect(await read(pdf(['Hello (world)', '', 'Page three']))).toEqual({
      text: '[page 1]\nHello (world)\n\n[page 2: no text, possibly a scan]\n\n[page 3]\nPage three',
      pages: 3,
      nextPage: null,
      truncated: false,
    });
  });

  it('stops between pages at the cap, and says where to go on', async () => {
    const file = pdf(['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)]);
    const first = await read(file, 1, 100);
    expect(first).toMatchObject({ text: `[page 1]\n${'a'.repeat(40)}\n\n[page 2]\n${'b'.repeat(40)}`, nextPage: 3, truncated: false });
    expect(await read(file, 3, 100)).toMatchObject({ text: `[page 3]\n${'c'.repeat(40)}`, nextPage: null });
    expect(await read(file, 9, 100)).toMatchObject({ text: '', pages: 3, nextPage: null });
  });

  it('cuts a single page that is over the cap, and says so', async () => {
    expect(await read(pdf(['z'.repeat(80), 'next']), 1, 30)).toMatchObject({ text: `[page 1]\n${'z'.repeat(21)}`, nextPage: 2, truncated: true });
  });

  it('a scan, a locked file and a broken one each say which they are', async () => {
    expect(await read(pdf(['', '']))).toEqual({ error: 'no_text' });
    expect(await read(pdf(['x'], { locked: true }))).toEqual({ error: 'password_protected' });
    expect(await read(Buffer.from('%PDF-1.7 nonsense'))).toEqual({ error: 'not_readable_here' });
  });

  it('gives up after the time limit, and the next file is read as usual', async () => {
    const limits = { ...PDF_LIMITS, timeoutMs: 1 };
    const broken: Error[] = [];
    expect(await readPdf(pdf(['x']), { fromPage: 1, maxChars: 10 }, (e) => broken.push(e), limits)).toEqual({ error: 'not_readable_here' });
    expect(broken).toEqual([]);
    // More than the reader takes at once: each waits its turn and every slot is given back.
    const all = await Promise.all(Array.from({ length: 6 }, () => read(pdf(['ok']))));
    expect(all.map((r) => ('text' in r ? r.text : r.error))).toEqual(Array(6).fill('[page 1]\nok'));
  });

  it('a small file that unpacks to hundreds of megabytes is stopped, with the server still answering', async () => {
    const bomb = pdfBomb(400);
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    let ticks = 0;
    const beat = setInterval(() => ticks++, 10);
    const limits = { ...PDF_LIMITS, memoryBytes: 150 * 1024 * 1024 };
    const res = await readPdf(bomb, { fromPage: 1, maxChars: 1000 }, undefined, limits);
    clearInterval(beat);
    expect(res).toEqual({ error: 'not_readable_here' });
    expect(ticks).toBeGreaterThan(2);
  });
});
