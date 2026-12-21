import { ObjectId, type Db } from 'mongodb';
import { collections, type SessionDoc } from '../db/collections.js';
import { randomSecret, sha256Hex } from '../lib/tokens.js';

/** Refresh-token sessions — SPEC §1.3. One document per refresh token; see SessionDoc. */

/** Stores a new refresh token in a family. Returns the token (shown once; only its hash is kept). */
export async function issueRefreshToken(
  db: Db,
  userId: ObjectId,
  familyId: ObjectId,
  ttlDays: number,
): Promise<string> {
  const now = new Date();
  const token = randomSecret('rt');
  const doc: SessionDoc = {
    _id: new ObjectId(),
    userId,
    familyId,
    refreshHash: sha256Hex(token),
    createdAt: now,
    expiresAt: new Date(now.getTime() + ttlDays * 86_400_000),
    rotatedAt: null,
    revokedAt: null,
  };
  await collections(db).sessions.insertOne(doc);
  return token;
}

export type RotateResult =
  | { kind: 'rotated'; sessionId: ObjectId; userId: ObjectId; familyId: ObjectId }
  | { kind: 'reused'; userId: ObjectId }
  | { kind: 'invalid' };

/**
 * Marks a refresh token as used, in one atomic write: of two requests racing with the same
 * token, exactly one gets 'rotated' and the other sees it as already rotated ('reused').
 * 'invalid' covers unknown, revoked and expired tokens.
 */
export async function rotateRefreshToken(db: Db, token: string): Promise<RotateResult> {
  const { sessions } = collections(db);
  const refreshHash = sha256Hex(token);
  const now = new Date();
  const doc = await sessions.findOneAndUpdate(
    { refreshHash, rotatedAt: null, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { rotatedAt: now } },
    { projection: { userId: 1, familyId: 1 } },
  );
  if (doc) return { kind: 'rotated', sessionId: doc._id, userId: doc.userId, familyId: doc.familyId };

  const existing = await sessions.findOne({ refreshHash }, { projection: { userId: 1, rotatedAt: 1 } });
  if (existing?.rotatedAt) return { kind: 'reused', userId: existing.userId };
  return { kind: 'invalid' };
}

/** Revokes every still-valid token of a user (reuse detection; also used by admin disable). */
export async function revokeAllSessions(db: Db, userId: ObjectId): Promise<number> {
  const res = await collections(db).sessions.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  return res.modifiedCount;
}

/** Revokes a whole token family (logout). Returns false if the token is unknown. */
export async function revokeFamilyOfToken(db: Db, token: string): Promise<boolean> {
  const { sessions } = collections(db);
  const doc = await sessions.findOne({ refreshHash: sha256Hex(token) }, { projection: { familyId: 1 } });
  if (!doc) return false;
  await sessions.updateMany({ familyId: doc.familyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
  return true;
}

/** Whether a session document has been revoked (or no longer exists). */
export async function isSessionRevoked(db: Db, sessionId: ObjectId): Promise<boolean> {
  const doc = await collections(db).sessions.findOne({ _id: sessionId }, { projection: { revokedAt: 1 } });
  return !doc || doc.revokedAt !== null;
}

/**
 * Whether a session family still has a live refresh token. Logout, password change, reuse
 * detection and the admin disabling a user all revoke the tokens, so a family with none left
 * is over, and so is its access token (SPEC §1.3).
 */
export async function isFamilyActive(db: Db, familyId: ObjectId, userId: ObjectId): Promise<boolean> {
  const n = await collections(db).sessions.countDocuments(
    { familyId, userId, revokedAt: null, expiresAt: { $gt: new Date() } },
    { limit: 1 },
  );
  return n > 0;
}

/** Revokes every session of the user except one family (password change keeps the caller logged in). */
export async function revokeOtherSessions(db: Db, userId: ObjectId, keepFamilyId: ObjectId): Promise<number> {
  const res = await collections(db).sessions.updateMany(
    { userId, familyId: { $ne: keepFamilyId }, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  return res.modifiedCount;
}

export async function revokeFamily(db: Db, familyId: ObjectId): Promise<void> {
  await collections(db).sessions.updateMany({ familyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}
