import { ObjectId, type Db } from 'mongodb';
import { collections, type UploadGrantDoc } from '../db/collections.js';

/** One-time upload links — SPEC §5.3. Only the SHA-256 of a link's secret is stored. */

export async function insertUploadGrant(db: Db, grant: Omit<UploadGrantDoc, '_id'>): Promise<void> {
  await collections(db).uploadGrants.insertOne({ _id: new ObjectId(), ...grant });
}

/** Null if the link is unknown, used or past its time. */
export async function findUploadGrant(db: Db, secretHash: string): Promise<UploadGrantDoc | null> {
  return collections(db).uploadGrants.findOne({ secretHash, expiresAt: { $gt: new Date() } });
}

/** Uses the link up: true for exactly one of the requests that arrive with it. */
export async function claimUploadGrant(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  return (await collections(db).uploadGrants.deleteOne({ _id: id, userId, expiresAt: { $gt: new Date() } })).deletedCount === 1;
}
