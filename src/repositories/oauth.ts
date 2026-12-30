import { ObjectId, type Db } from 'mongodb';
import { collections, type ApiTokenDoc, type OAuthCodeDoc } from '../db/collections.js';
import { randomSecret, sha256Hex } from '../lib/tokens.js';

/**
 * Authorization codes, refresh tokens and connected apps — SPEC §1.8. A connected app IS an API token
 * document with an `oauth` field: its access token is the token's value, replaced at each refresh. So
 * listing, revoking, sending limits and upload links work as for any other token.
 */

/** Returns the code (only its hash is kept). */
export async function insertCode(db: Db, input: Omit<OAuthCodeDoc, '_id' | 'codeHash' | 'usedAt' | 'replayed'>): Promise<string> {
  const code = randomSecret('mcc');
  await collections(db).oauthCodes.insertOne({ _id: new ObjectId(), codeHash: sha256Hex(code), usedAt: null, replayed: false, ...input });
  return code;
}

/** Also finds a used code, so that using it again can be noticed. */
export async function findCode(db: Db, code: string): Promise<OAuthCodeDoc | null> {
  return collections(db).oauthCodes.findOne({ codeHash: sha256Hex(code), expiresAt: { $gt: new Date() } });
}

/** True for exactly one of the requests that arrive with the code. */
export async function claimCode(db: Db, id: ObjectId): Promise<boolean> {
  const now = new Date();
  const res = await collections(db).oauthCodes.updateOne({ _id: id, usedAt: null, expiresAt: { $gt: now } }, { $set: { usedAt: now } });
  return res.modifiedCount === 1;
}

export async function markReplayed(db: Db, id: ObjectId): Promise<void> {
  await collections(db).oauthCodes.updateOne({ _id: id }, { $set: { replayed: true } });
}

export async function wasReplayed(db: Db, id: ObjectId): Promise<boolean> {
  return (await collections(db).oauthCodes.countDocuments({ _id: id, replayed: true }, { limit: 1 })) > 0;
}

const DISPLAY_PREFIX_LENGTH = 8;

/** Creates the connection an approved code stands for. Returns its first access token. */
export async function insertGrant(db: Db, code: OAuthCodeDoc, accessExpiresAt: Date): Promise<string> {
  const token = randomSecret('mcp');
  const doc: ApiTokenDoc = {
    _id: code.grantId,
    userId: code.userId,
    name: code.name,
    tokenHash: sha256Hex(token),
    prefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
    scopes: code.scopes,
    sendTo: code.sendTo,
    createdAt: new Date(),
    expiresAt: code.grantExpiresAt,
    lastUsedAt: null,
    revokedAt: null,
    oauth: { clientId: code.clientId, host: code.clientHost, accessExpiresAt },
  };
  await collections(db).apiTokens.insertOne(doc);
  return token;
}

export type Grant = Pick<ApiTokenDoc, '_id' | 'userId' | 'scopes' | 'expiresAt'>;

/** A connection that is neither revoked nor past the date the user set. */
const live = (id: ObjectId, userId: ObjectId, now: Date) => ({
  _id: id,
  userId,
  oauth: { $exists: true },
  revokedAt: null,
  $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
});

export async function findLiveGrant(db: Db, userId: ObjectId, id: ObjectId): Promise<Grant | null> {
  return collections(db).apiTokens.findOne(live(id, userId, new Date()), { projection: { userId: 1, scopes: 1, expiresAt: 1 } });
}

/** Replaces the access token, in one write that fails if the connection ended meanwhile. The rights are not touched. */
export async function renewAccessToken(db: Db, userId: ObjectId, id: ObjectId, accessExpiresAt: Date): Promise<string | null> {
  const token = randomSecret('mcp');
  const res = await collections(db).apiTokens.updateOne(live(id, userId, new Date()), {
    $set: { tokenHash: sha256Hex(token), prefix: token.slice(0, DISPLAY_PREFIX_LENGTH), 'oauth.accessExpiresAt': accessExpiresAt },
  });
  return res.matchedCount === 1 ? token : null;
}

export async function insertRefreshToken(db: Db, input: { userId: ObjectId; grantId: ObjectId; clientId: string; expiresAt: Date }): Promise<string> {
  const token = randomSecret('mcr');
  await collections(db).oauthRefreshTokens.insertOne({ _id: new ObjectId(), tokenHash: sha256Hex(token), createdAt: new Date(), usedAt: null, ...input });
  return token;
}

export async function findRefreshToken(db: Db, token: string) {
  return collections(db).oauthRefreshTokens.findOne({ tokenHash: sha256Hex(token), expiresAt: { $gt: new Date() } });
}

/** True for exactly one of the requests that arrive with the refresh token. */
export async function claimRefreshToken(db: Db, id: ObjectId): Promise<boolean> {
  const res = await collections(db).oauthRefreshTokens.updateOne({ _id: id, usedAt: null }, { $set: { usedAt: new Date() } });
  return res.modifiedCount === 1;
}
