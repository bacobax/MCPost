import { ObjectId, type Db } from 'mongodb';
import { knownScopes, knownSendTo, type Scope, type SendTo } from '../auth/scopes.js';
import { collections, type ApiTokenDoc } from '../db/collections.js';
import { randomSecret, sha256Hex } from '../lib/tokens.js';

/**
 * User API tokens — SPEC §1.4. The `mcp_…` value is returned once, at creation or rotation;
 * only its SHA-256 hash is stored, and no view here ever contains the hash.
 * Every query is filtered by `userId`: another user's token is simply not found.
 */

export interface ApiTokenView {
  id: string;
  name: string;
  scopes: Scope[];
  sendTo: SendTo;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  /** For an app connected with OAuth (SPEC §1.8), the host that identifies it; null for a token the user made. */
  appHost: string | null;
}

type ViewDoc = Pick<
  ApiTokenDoc,
  '_id' | 'name' | 'scopes' | 'sendTo' | 'prefix' | 'createdAt' | 'lastUsedAt' | 'expiresAt' | 'revokedAt' | 'oauth'
>;

/** Excludes `tokenHash`, so it is never read for a response. */
const VIEW_PROJECTION = {
  name: 1,
  scopes: 1,
  sendTo: 1,
  prefix: 1,
  createdAt: 1,
  lastUsedAt: 1,
  expiresAt: 1,
  revokedAt: 1,
  'oauth.host': 1,
} as const;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toView(doc: ViewDoc): ApiTokenView {
  return {
    id: doc._id.toHexString(),
    name: doc.name,
    scopes: knownScopes(doc.scopes),
    sendTo: knownSendTo(doc.sendTo),
    prefix: doc.prefix,
    createdAt: doc.createdAt.toISOString(),
    lastUsedAt: iso(doc.lastUsedAt),
    expiresAt: iso(doc.expiresAt),
    revokedAt: iso(doc.revokedAt),
    appHost: doc.oauth?.host ?? null,
  };
}

const TOKEN_PREFIX = 'mcp';
const DISPLAY_PREFIX_LENGTH = 8; // "mcp_" + 4 random characters

/** Creates a token. Returns its view and the value, which the caller must show once. */
export async function createApiToken(
  db: Db,
  userId: ObjectId,
  input: { name: string; scopes: readonly Scope[]; sendTo?: SendTo; expiresAt: Date | null },
): Promise<{ view: ApiTokenView; token: string }> {
  const token = randomSecret(TOKEN_PREFIX);
  const doc: ApiTokenDoc = {
    _id: new ObjectId(),
    userId,
    name: input.name,
    tokenHash: sha256Hex(token),
    prefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
    scopes: [...new Set(input.scopes)],
    sendTo: input.sendTo ?? 'none',
    createdAt: new Date(),
    expiresAt: input.expiresAt,
    lastUsedAt: null,
    revokedAt: null,
  };
  await collections(db).apiTokens.insertOne(doc);
  return { view: toView(doc), token };
}

/** The user's tokens, oldest first, including revoked and expired ones (they show their dates). */
export async function listApiTokens(db: Db, userId: ObjectId): Promise<ApiTokenView[]> {
  const docs = await collections(db)
    .apiTokens.find({ userId }, { projection: VIEW_PROJECTION, sort: { createdAt: 1 } })
    .toArray();
  return docs.map(toView);
}

/**
 * Replaces a token's value, in one atomic write: the old value stops working at once.
 * Only a token that is neither revoked nor expired can be rotated, so rotation never brings
 * a revoked token back. A connected app renews its own token (SPEC §1.8), so it is not found here.
 * Returns null if there is no such token for this user.
 */
export async function rotateApiToken(
  db: Db,
  userId: ObjectId,
  id: ObjectId,
): Promise<{ id: string; token: string } | null> {
  const token = randomSecret(TOKEN_PREFIX);
  const now = new Date();
  // Upload links made with the old value end with it (SPEC §5.3). First, so a failure here changes nothing.
  await collections(db).uploadGrants.deleteMany({ userId, tokenId: id });
  const doc = await collections(db).apiTokens.findOneAndUpdate(
    { _id: id, userId, oauth: { $exists: false }, revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
    {
      $set: {
        tokenHash: sha256Hex(token),
        prefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
        lastUsedAt: null,
      },
    },
    { projection: { _id: 1 } },
  );
  return doc ? { id: doc._id.toHexString(), token } : null;
}

/**
 * Revokes a token. Idempotent: revoking an already revoked token succeeds.
 * Returns false if the user has no such token.
 */
export async function revokeApiToken(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  const { apiTokens } = collections(db);
  const res = await apiTokens.updateOne({ _id: id, userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
  if (res.modifiedCount > 0) return true;
  return (await apiTokens.countDocuments({ _id: id, userId }, { limit: 1 })) > 0;
}

/** What the API token guard needs to know about a presented token. */
export interface UsableApiToken {
  id: ObjectId;
  userId: ObjectId;
  scopes: Scope[];
  sendTo: SendTo;
  /** From an OAuth connection: good for /mcp only (SPEC §1.8). */
  viaOAuth: boolean;
}

/**
 * Looks a presented `mcp_…` value up by its hash. Revoked and expired tokens are not found,
 * nor is the access token of a connected app past its hour.
 * (The lookup key is a hash, so its timing reveals nothing about the stored values.)
 */
export async function findUsableApiToken(db: Db, value: string): Promise<UsableApiToken | null> {
  const doc = await collections(db).apiTokens.findOne(
    {
      tokenHash: sha256Hex(value),
      revokedAt: null,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    },
    { projection: { userId: 1, scopes: 1, sendTo: 1, 'oauth.accessExpiresAt': 1 } },
  );
  if (!doc || (doc.oauth && doc.oauth.accessExpiresAt <= new Date())) return null;
  return { id: doc._id, userId: doc.userId, scopes: knownScopes(doc.scopes), sendTo: knownSendTo(doc.sendTo), viaOAuth: doc.oauth !== undefined };
}

/** Whether this user's token is still neither revoked nor expired. */
export async function isApiTokenUsable(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  const found = await collections(db).apiTokens.countDocuments(
    { _id: id, userId, revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
    { limit: 1 },
  );
  return found > 0;
}

/**
 * Records that a token was used, at most once per `minIntervalMs`. One conditional write with no
 * in-memory state, so it is the same on several server processes, and a burst of requests
 * costs one write.
 */
export async function touchApiToken(db: Db, id: ObjectId, minIntervalMs = 60_000): Promise<void> {
  const now = new Date();
  await collections(db).apiTokens.updateOne(
    { _id: id, $or: [{ lastUsedAt: null }, { lastUsedAt: { $lt: new Date(now.getTime() - minIntervalMs) } }] },
    { $set: { lastUsedAt: now } },
  );
}
