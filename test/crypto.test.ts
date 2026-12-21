import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from '../src/lib/crypto.js';

/** AES-256-GCM helper for mailbox app passwords — SPEC §3, §9. */

const key = Buffer.alloc(32, 1);
const aad = 'mailbox:user1:box1';

describe('encryptSecret / decryptSecret', () => {
  it('round-trips, including spaces and non-ASCII', () => {
    for (const secret of ['abcd efgh ijkl mnop', 'pässwörd-日本語-🔑', 'x', 'y'.repeat(256)]) {
      expect(decryptSecret(key, encryptSecret(key, secret, aad), aad)).toBe(secret);
    }
  });

  it('has the v1.<iv>.<tag>.<ciphertext> form and never contains the plaintext', () => {
    const stored = encryptSecret(key, 'hunter2-hunter2', aad);
    expect(stored).toMatch(/^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/); // 12-byte IV, 16-byte tag
    expect(stored).not.toContain('hunter2');
  });

  it('uses a new random IV each time, so equal secrets give different ciphertexts', () => {
    const a = encryptSecret(key, 'same secret', aad);
    const b = encryptSecret(key, 'same secret', aad);
    expect(a).not.toBe(b);
    expect(a.split('.')[1]).not.toBe(b.split('.')[1]);
  });

  describe('fails (throws) when', () => {
    const stored = encryptSecret(key, 'a secret worth hiding', aad);
    const [version, iv, tag, ciphertext] = stored.split('.') as [string, string, string, string];
    // Flips the first character of a base64url part to a different one.
    const flip = (part: string) => (part[0] === 'A' ? 'B' : 'A') + part.slice(1);

    it.each([
      ['the ciphertext is tampered with', [version, iv, tag, flip(ciphertext)].join('.')],
      ['the tag is tampered with', [version, iv, flip(tag), ciphertext].join('.')],
      ['the IV is tampered with', [version, flip(iv), tag, ciphertext].join('.')],
      ['the value is truncated', stored.slice(0, -4)],
      ['the version is unknown', ['v2', iv, tag, ciphertext].join('.')],
      ['a part is missing', [version, iv, tag].join('.')],
      ['there is an extra part', `${stored}.extra`],
      ['it is not an encrypted value at all', 'plain text'],
      ['it is empty', ''],
    ])('%s', (_name, value) => {
      expect(() => decryptSecret(key, value, aad)).toThrow();
    });

    it('the AAD differs: a ciphertext cannot be moved to another record or user', () => {
      expect(() => decryptSecret(key, stored, 'mailbox:user1:box2')).toThrow();
      expect(() => decryptSecret(key, stored, 'mailbox:user2:box1')).toThrow();
      expect(() => decryptSecret(key, stored, '')).toThrow();
    });

    it('the key differs', () => {
      expect(() => decryptSecret(Buffer.alloc(32, 2), stored, aad)).toThrow();
    });

    it('the error does not leak the secret', () => {
      try {
        decryptSecret(Buffer.alloc(32, 2), stored, aad);
      } catch (err) {
        expect(String(err)).not.toContain('a secret worth hiding');
      }
    });
  });
});
