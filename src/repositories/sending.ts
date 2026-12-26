import { MongoServerError, ObjectId, type Db } from 'mongodb';
import { collections, type SendLogDoc } from '../db/collections.js';

/**
 * What sending with an API token needs — SPEC §5.5: the recipients a user approved, how many messages
 * tokens sent today, and the record of each. Every query is filtered by `userId`.
 */

export interface RecipientView {
  id: string;
  email: string;
  createdAt: string;
}

export async function listRecipients(db: Db, userId: ObjectId): Promise<RecipientView[]> {
  const docs = await collections(db).recipients.find({ userId }).sort({ email: 1 }).toArray();
  return docs.map((d) => ({ id: d._id.toHexString(), email: d.email, createdAt: d.createdAt.toISOString() }));
}

export function countRecipients(db: Db, userId: ObjectId): Promise<number> {
  return collections(db).recipients.countDocuments({ userId });
}

/** Approves an address (lowercase). One already there stays as it is. */
export async function insertRecipient(db: Db, userId: ObjectId, email: string, now: Date): Promise<{ recipient: RecipientView; created: boolean }> {
  const _id = new ObjectId();
  const { recipients } = collections(db);
  const write = () =>
    recipients.findOneAndUpdate({ userId, email }, { $setOnInsert: { _id, createdAt: now } }, { upsert: true, returnDocument: 'after' });
  const doc = await write().catch((err: unknown) => {
    // Approved twice at once: the unique index lets one in, and the other then finds it.
    if (err instanceof MongoServerError && err.code === 11000) return write();
    throw err;
  });
  if (!doc) throw new Error('upsert returned nothing');
  return { recipient: { id: doc._id.toHexString(), email: doc.email, createdAt: doc.createdAt.toISOString() }, created: doc._id.equals(_id) };
}

export async function deleteRecipient(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  return (await collections(db).recipients.deleteOne({ _id: id, userId })).deletedCount > 0;
}

/** Which of these addresses the user approved, in lowercase. */
export async function approvedAmong(db: Db, userId: ObjectId, emails: string[]): Promise<Set<string>> {
  const wanted = [...new Set(emails.map((e) => e.toLowerCase()))];
  if (wanted.length === 0) return new Set();
  const docs = await collections(db).recipients.find({ userId, email: { $in: wanted } }, { projection: { email: 1 } }).toArray();
  return new Set(docs.map((d) => d.email));
}

/**
 * Takes one of today's sends (UTC). false = none left. The limit is part of the write, and it is in
 * the database: it holds across requests at the same moment, restarts and several server processes.
 */
export async function takeDailySend(db: Db, userId: ObjectId, max: number, now: Date): Promise<boolean> {
  if (max <= 0) return false;
  const day = now.toISOString().slice(0, 10);
  const take = (upsert: boolean) =>
    collections(db).sendCounts.updateOne(
      { userId, day, count: { $lt: max } },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + 2 * 86_400_000) } },
      { upsert },
    );
  try {
    await take(true);
    return true;
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    // Today's count exists: it is full, or another first send of the day just made it.
    return (await take(false)).matchedCount > 0;
  }
}

/** Written before the message goes out, as 'unknown': if the server dies meanwhile, that is the truth. */
export async function insertSendLog(db: Db, entry: Omit<SendLogDoc, '_id' | 'outcome'>): Promise<ObjectId> {
  const _id = new ObjectId();
  await collections(db).sendLog.insertOne({ _id, ...entry, outcome: 'unknown' });
  return _id;
}

export async function setSendOutcome(db: Db, userId: ObjectId, id: ObjectId, outcome: 'sent' | 'failed'): Promise<void> {
  await collections(db).sendLog.updateOne({ _id: id, userId }, { $set: { outcome } });
}

export interface SendLogView {
  id: string;
  tokenName: string;
  draftId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  attachments: string[];
  at: string;
  outcome: SendLogDoc['outcome'];
}

/** Newest first. */
export async function listSendLog(db: Db, userId: ObjectId, limit: number): Promise<SendLogView[]> {
  const c = collections(db);
  const docs = await c.sendLog.find({ userId }).sort({ at: -1, _id: -1 }).limit(limit).toArray();
  // Revoked tokens are kept, so their names are still there.
  const tokens = await c.apiTokens.find({ userId, _id: { $in: docs.map((d) => d.tokenId) } }, { projection: { name: 1 } }).toArray();
  const names = new Map(tokens.map((t) => [t._id.toHexString(), t.name]));
  return docs.map((d) => ({
    id: d._id.toHexString(),
    tokenName: names.get(d.tokenId.toHexString()) ?? '',
    draftId: d.draftId.toHexString(),
    from: d.from,
    to: d.to,
    cc: d.cc,
    bcc: d.bcc,
    subject: d.subject,
    attachments: d.attachments,
    at: d.at.toISOString(),
    outcome: d.outcome,
  }));
}
