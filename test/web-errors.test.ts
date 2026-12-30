import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BY_CODE, BY_MESSAGE, italianError } from '../web/src/error-messages.js';

const source = globSync('src/**/*.ts')
  .map((file) => readFileSync(file, 'utf8'))
  .join('\n');

/** The web app shows server errors in Italian (SPEC §1.7). */
describe('Italian error messages', () => {
  it('cover every error code the server throws', () => {
    const codes = [...source.matchAll(/AppError\(\s*\d+,\s*'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(codes.length).toBeGreaterThan(50);
    expect([...new Set(codes)].filter((code) => !BY_CODE[code])).toEqual([]);
  });

  it('match messages the server still sends', () => {
    expect(Object.keys(BY_MESSAGE).filter((message) => !source.includes(`'${message}'`))).toEqual([]);
  });

  it('prefer the exact message, then the code, then the original', () => {
    expect(italianError('not_found', 'Draft not found')).toBe('Bozza non trovata.');
    expect(italianError('not_found', 'Route GET /nope not found')).toBe('L’elemento non esiste più.');
    expect(italianError('something_new', 'As the server wrote it')).toBe('As the server wrote it');
  });

  it('keep how long to wait', () => {
    expect(italianError('rate_limited', 'Too many requests, retry in 1 minute')).toBe('Troppe richieste: riprova tra 1 minuto.');
    expect(italianError('rate_limited', 'Too many requests, retry in 42 seconds')).toBe('Troppe richieste: riprova tra 42 secondi.');
  });
});
