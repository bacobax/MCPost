import { describe, expect, it } from 'vitest';
import { getProvider, PROVIDER_IDS, PROVIDERS } from '../src/providers/index.js';

/** Provider adapters — SPEC §2. The hosts are fixed here; a request can never name one. */

describe('providers', () => {
  it('Gmail and Aruba are the supported providers', () => {
    expect([...PROVIDER_IDS]).toEqual(['gmail', 'aruba']);
    expect(Object.keys(PROVIDERS)).toEqual(['gmail', 'aruba']);
  });

  it('Gmail uses the hosts in SPEC §2, over implicit TLS', () => {
    expect(getProvider('gmail')).toMatchObject({
      id: 'gmail',
      imap: { host: 'imap.gmail.com', port: 993, secure: true },
      smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
      auth: 'app-password',
    });
  });

  it('Aruba uses the hosts in SPEC §2, over implicit TLS', () => {
    expect(getProvider('aruba')).toMatchObject({
      id: 'aruba',
      imap: { host: 'imaps.aruba.it', port: 993, secure: true },
      smtp: { host: 'smtps.aruba.it', port: 465, secure: true },
      auth: 'app-password',
    });
  });

  it('Gmail ignores the spaces Google shows in an app password; Aruba keeps the password as typed', () => {
    expect(getProvider('gmail').normalizePassword('abcd efgh  ijkl\tmnop')).toBe('abcdefghijklmnop');
    expect(getProvider('aruba').normalizePassword('my pass word')).toBe('my pass word');
  });
});
