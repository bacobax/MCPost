import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM for secrets that must be read back later (mailbox app passwords, SPEC §3).
 * Passwords for users are hashed with argon2id instead; this is only for credentials the server
 * has to present to a mail provider.
 *
 * Stored form: `v1.<iv>.<tag>.<ciphertext>`, each part base64url.
 *  - A new random 12-byte IV for every encryption, so equal plaintexts give different ciphertexts.
 *  - `aad` (additional authenticated data) is not stored. The caller passes the owner and record id,
 *    so a ciphertext copied into another record, or another user's, no longer decrypts.
 *  - The version prefix lets the format or key change later without guessing.
 */

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function encryptSecret(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ciphertext].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

/** Throws if the value is malformed, tampered with, or the key or `aad` is wrong. */
export function decryptSecret(key: Buffer, stored: string, aad: string): string {
  const [version, iv, tag, ciphertext, ...rest] = stored.split('.');
  if (version !== VERSION || !iv || !tag || ciphertext === undefined || rest.length > 0) {
    throw new Error('Unsupported or malformed encrypted value');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}
