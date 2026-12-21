import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Secret values (invite codes, later API and refresh tokens) are random, prefixed so their
 * kind is obvious (`inv_…`, `mcp_…`), shown once, and stored only as a SHA-256 hash.
 */

/** A new random secret: `<prefix>_` + 32 random bytes in base64url (43 chars). */
export function randomSecret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

/** SHA-256 as hex. Used to store and look up secrets without keeping their value. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** SHA-256 as raw bytes, for constant-time comparison. */
export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time check of a presented secret against a precomputed SHA-256 digest.
 * Hashing first makes both sides the same length, so timingSafeEqual never throws
 * and the comparison time doesn't depend on where the values differ or on their length.
 */
export function matchesDigest(presented: string, expectedDigest: Buffer): boolean {
  return timingSafeEqual(sha256(presented), expectedDigest);
}

/**
 * Extracts the token from `Authorization: Bearer <token>`.
 * Returns undefined for a missing header, another scheme, or an empty token
 * (Bruno sends `Bearer ` when a secret variable isn't set).
 */
export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer[ ]+(\S+)\s*$/i.exec(header);
  return match?.[1];
}
