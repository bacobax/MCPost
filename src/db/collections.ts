import type { Collection, Db, ObjectId } from 'mongodb';
import type { Scope } from '../auth/scopes.js';
import type { ProviderId } from '../providers/index.js';

/*
 * MongoDB collections and their document shapes — SPEC §10.
 * Only repositories (src/repositories/) touch these directly.
 * Dates are stored as BSON dates; the repositories turn them into ISO strings for the API.
 */

export interface InviteDoc {
  _id: ObjectId;
  /** SHA-256 hex of the invite code. The code itself is never stored. */
  codeHash: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  usedBy: ObjectId | null;
  revokedAt: Date | null;
}

export interface UserDoc {
  _id: ObjectId;
  /** Lowercase, unique. */
  username: string;
  /** argon2id hash (step 2). Never returned by the API. */
  passwordHash: string;
  disabled: boolean;
  createdAt: Date;
}

/**
 * One document per refresh token (SPEC §1.3). A login starts a token family (`familyId`);
 * each refresh marks the presented token `rotatedAt` and adds the next token to the same family.
 * Presenting a token that was already rotated is treated as theft: every session of the user is revoked.
 */
export interface SessionDoc {
  _id: ObjectId;
  userId: ObjectId;
  familyId: ObjectId;
  /** SHA-256 hex of the refresh token. The token itself is never stored. */
  refreshHash: string;
  createdAt: Date;
  expiresAt: Date;
  /** Set when this token was exchanged for the next one. */
  rotatedAt: Date | null;
  /** Set by logout, password change, reuse detection, or the admin disabling the user. */
  revokedAt: Date | null;
}

/** User API tokens (SPEC §1.4). The `mcp_…` value itself is never stored. */
export interface ApiTokenDoc {
  _id: ObjectId;
  userId: ObjectId;
  name: string;
  /** SHA-256 hex of the token value. */
  tokenHash: string;
  /** First characters of the token (`mcp_Ab3x`), so the user can tell tokens apart in a list. */
  prefix: string;
  scopes: Scope[];
  createdAt: Date;
  /** null = never expires. */
  expiresAt: Date | null;
  /** Set by requireApiToken (step 4). */
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

/** A registered mailbox (SPEC §3). The app password is stored only encrypted. */
export interface MailboxDoc {
  _id: ObjectId;
  userId: ObjectId;
  provider: ProviderId;
  /** Trimmed and lowercased. Unique per user. */
  address: string;
  /** AES-256-GCM, `v1.<iv>.<tag>.<ciphertext>` (src/lib/crypto.ts). Never returned by the API. */
  credEnc: string;
  label: string | null;
  createdAt: Date;
}

export interface Collections {
  invites: Collection<InviteDoc>;
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  apiTokens: Collection<ApiTokenDoc>;
  mailboxes: Collection<MailboxDoc>;
}

export function collections(db: Db): Collections {
  return {
    invites: db.collection<InviteDoc>('invites'),
    users: db.collection<UserDoc>('users'),
    sessions: db.collection<SessionDoc>('sessions'),
    apiTokens: db.collection<ApiTokenDoc>('apiTokens'),
    mailboxes: db.collection<MailboxDoc>('mailboxes'),
  };
}

/**
 * Creates the indexes the app relies on. Idempotent: safe to run on every startup.
 * No TTL index on invites: expired and used invites stay, so the admin can see their history.
 */
export async function ensureIndexes(db: Db): Promise<void> {
  const c = collections(db);
  await Promise.all([
    c.invites.createIndex({ codeHash: 1 }, { unique: true, name: 'codeHash_unique' }),
    c.invites.createIndex({ createdAt: -1 }, { name: 'createdAt_desc' }),
    c.users.createIndex({ username: 1 }, { unique: true, name: 'username_unique' }),
    c.sessions.createIndex({ userId: 1 }, { name: 'userId' }),
    c.sessions.createIndex({ refreshHash: 1 }, { unique: true, name: 'refreshHash_unique' }),
    c.sessions.createIndex({ familyId: 1 }, { name: 'familyId' }),
    // Expired refresh tokens are useless, so MongoDB may delete them (unlike invites).
    c.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }),
    c.apiTokens.createIndex({ userId: 1 }, { name: 'userId' }),
    c.apiTokens.createIndex({ tokenHash: 1 }, { unique: true, name: 'tokenHash_unique' }),
    c.mailboxes.createIndex({ userId: 1, address: 1 }, { unique: true, name: 'userId_address_unique' }),
  ]);
}
