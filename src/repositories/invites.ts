import { ObjectId, type Db } from 'mongodb';
import { collections, type InviteDoc } from '../db/collections.js';
import { randomSecret, sha256Hex } from '../lib/tokens.js';

/** Invite codes — SPEC §1.2. */

export type InviteStatus = 'open' | 'used' | 'expired' | 'revoked';

export interface InviteView {
  id: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
  revokedAt: string | null;
  status: InviteStatus;
}

/** Status is derived when reading. Order: revoked, then used, then expired, then open. */
export function inviteStatus(doc: Pick<InviteDoc, 'revokedAt' | 'usedAt' | 'expiresAt'>, now = new Date()): InviteStatus {
  if (doc.revokedAt) return 'revoked';
  if (doc.usedAt) return 'used';
  if (doc.expiresAt <= now) return 'expired';
  return 'open';
}

const VIEW_PROJECTION = { codeHash: 0 } as const;

function toView(doc: Omit<InviteDoc, 'codeHash'>, now: Date): InviteView {
  return {
    id: doc._id.toHexString(),
    createdAt: doc.createdAt.toISOString(),
    expiresAt: doc.expiresAt.toISOString(),
    usedAt: doc.usedAt?.toISOString() ?? null,
    usedBy: doc.usedBy?.toHexString() ?? null,
    revokedAt: doc.revokedAt?.toISOString() ?? null,
    status: inviteStatus(doc, now),
  };
}

/** Creates an invite. Returns the code once: only its hash is stored. */
export async function createInvite(
  db: Db,
  expiresInHours: number,
): Promise<{ id: string; code: string; expiresAt: string }> {
  const now = new Date();
  const code = randomSecret('inv');
  const doc: InviteDoc = {
    _id: new ObjectId(),
    codeHash: sha256Hex(code),
    createdAt: now,
    expiresAt: new Date(now.getTime() + expiresInHours * 3_600_000),
    usedAt: null,
    usedBy: null,
    revokedAt: null,
  };
  await collections(db).invites.insertOne(doc);
  return { id: doc._id.toHexString(), code, expiresAt: doc.expiresAt.toISOString() };
}

/** All invites, newest first, without their code hashes. */
export async function listInvites(db: Db): Promise<InviteView[]> {
  const now = new Date();
  const docs = await collections(db)
    .invites.find({}, { projection: VIEW_PROJECTION, sort: { createdAt: -1 } })
    .toArray();
  return docs.map((doc) => toView(doc, now));
}

export type RevokeInviteResult = 'revoked' | 'already_revoked' | 'used' | 'not_found';

/**
 * Revokes an unused invite in one atomic write, so it can't race with a registration
 * using the same invite (step 2 consumes invites with the mirror-image condition).
 */
export async function revokeInvite(db: Db, id: ObjectId): Promise<RevokeInviteResult> {
  const { invites } = collections(db);
  const res = await invites.updateOne(
    { _id: id, usedAt: null, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  if (res.matchedCount === 1) return 'revoked';

  const existing = await invites.findOne({ _id: id }, { projection: { usedAt: 1, revokedAt: 1 } });
  if (!existing) return 'not_found';
  if (existing.usedAt) return 'used';
  return 'already_revoked';
}

/**
 * Uses an open invite for a new account in one atomic write (SPEC §1.2): of two registrations
 * racing on the same code, exactly one matches. Returns the invite id, or null if the code is
 * unknown, used, revoked or expired.
 */
export async function consumeInvite(db: Db, code: string, userId: ObjectId): Promise<ObjectId | null> {
  const now = new Date();
  const doc = await collections(db).invites.findOneAndUpdate(
    { codeHash: sha256Hex(code), usedAt: null, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now, usedBy: userId } },
    { projection: { _id: 1 } },
  );
  return doc?._id ?? null;
}

/** Undoes consumeInvite when the account couldn't be created (e.g. the username was taken). */
export async function releaseInvite(db: Db, inviteId: ObjectId, userId: ObjectId): Promise<void> {
  await collections(db).invites.updateOne(
    { _id: inviteId, usedBy: userId },
    { $set: { usedAt: null, usedBy: null } },
  );
}

/** Removes an invite for good, whatever its status. An open code stops working. */
export async function deleteInvite(db: Db, id: ObjectId): Promise<boolean> {
  return (await collections(db).invites.deleteOne({ _id: id })).deletedCount === 1;
}
