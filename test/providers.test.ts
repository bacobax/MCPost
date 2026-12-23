import { describe, expect, it } from 'vitest';
import { getProvider, PROVIDER_IDS, PROVIDERS } from '../src/providers/index.js';

/** Provider adapters — SPEC §2. The hosts are fixed here; a request can never name one. */

describe('providers', () => {
  it('Gmail, Aruba and iCloud are the supported providers', () => {
    expect([...PROVIDER_IDS]).toEqual(['gmail', 'aruba', 'icloud']);
    expect(Object.keys(PROVIDERS)).toEqual(['gmail', 'aruba', 'icloud']);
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

  it('iCloud uses the hosts in SPEC §2: implicit TLS for IMAP, required STARTTLS for SMTP', () => {
    expect(getProvider('icloud')).toMatchObject({
      id: 'icloud',
      imap: { host: 'imap.mail.me.com', port: 993, secure: true },
      smtp: { host: 'smtp.mail.me.com', port: 587, secure: false, requireTLS: true },
      auth: 'app-password',
      savesSentCopy: false,
      nativeThreads: false,
    });
  });

  it('no provider logs in over a connection that may stay unencrypted', () => {
    for (const { imap, smtp } of Object.values(PROVIDERS)) {
      expect(imap.secure).toBe(true);
      expect(smtp.secure || smtp.requireTLS).toBe(true);
    }
  });

  it('iCloud IMAP takes the name part of an Apple address; everything else uses the full address', () => {
    const { imapUser } = getProvider('icloud');
    for (const domain of ['icloud.com', 'me.com', 'mac.com']) expect(imapUser(`jane.doe@${domain}`)).toBe('jane.doe');
    expect(imapUser('jane@example.test')).toBe('jane@example.test');
    expect(imapUser('jane@notme.com')).toBe('jane@notme.com');
    expect(getProvider('gmail').imapUser('jane@me.com')).toBe('jane@me.com');
    expect(getProvider('aruba').imapUser('jane@icloud.com')).toBe('jane@icloud.com');
  });

  it('iCloud keeps the hyphens of an app-specific password and drops stray spaces', () => {
    expect(getProvider('icloud').normalizePassword(' abcd-efgh-ijkl-mnop ')).toBe('abcd-efgh-ijkl-mnop');
  });

  it('Gmail ignores the spaces Google shows in an app password; Aruba keeps the password as typed', () => {
    expect(getProvider('gmail').normalizePassword('abcd efgh  ijkl\tmnop')).toBe('abcdefghijklmnop');
    expect(getProvider('aruba').normalizePassword('my pass word')).toBe('my pass word');
  });
});
