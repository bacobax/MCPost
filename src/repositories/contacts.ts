import { MongoServerError, ObjectId, type Db, type Filter } from 'mongodb';
import { collections, type ContactDoc } from '../db/collections.js';

/** Contacts — SPEC §5.4. Every query is filtered by `userId`: another user's contact is just not found. */

export interface ContactView {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  updatedAt: string;
}

const toView = (doc: ContactDoc): ContactView => ({
  id: doc._id.toHexString(),
  name: doc.name,
  email: doc.email,
  createdAt: doc.createdAt.toISOString(),
  updatedAt: doc.updatedAt.toISOString(),
});

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** By name. `search.name` and `search.email` are plain text, never patterns: a contact matches if either is part of it. */
export async function listContacts(
  db: Db,
  userId: ObjectId,
  search: { name: string; email: string } | null,
  limit: number,
): Promise<{ items: ContactView[]; total: number }> {
  const filter: Filter<ContactDoc> = {
    userId,
    ...(search ? { $or: [{ nameKey: { $regex: literal(search.name) } }, { email: { $regex: literal(search.email) } }] } : {}),
  };
  const { contacts } = collections(db);
  const [docs, total] = await Promise.all([
    contacts.find(filter).sort({ nameKey: 1 }).limit(limit).toArray(),
    contacts.countDocuments(filter),
  ]);
  return { items: docs.map(toView), total };
}

export async function contactExists(db: Db, userId: ObjectId, nameKey: string): Promise<boolean> {
  return (await collections(db).contacts.countDocuments({ userId, nameKey }, { limit: 1 })) > 0;
}

export function countContacts(db: Db, userId: ObjectId): Promise<number> {
  return collections(db).contacts.countDocuments({ userId });
}

/** Creates the contact of this name, or replaces what it says, in one atomic write. `previous` = the address it had. */
export async function upsertContact(
  db: Db,
  userId: ObjectId,
  input: { nameKey: string; name: string; email: string },
  now: Date,
): Promise<{ contact: ContactView; previous: string | null }> {
  const { nameKey, name, email } = input;
  const _id = new ObjectId();
  const write = () =>
    collections(db).contacts.findOneAndUpdate(
      { userId, nameKey },
      { $set: { name, email, updatedAt: now }, $setOnInsert: { _id, createdAt: now } },
      { upsert: true, returnDocument: 'before' },
    );
  const before = await write().catch((err: unknown) => {
    // Two first saves of one name at once: the unique index lets one in, and the other then finds it.
    if (err instanceof MongoServerError && err.code === 11000) return write();
    throw err;
  });
  return {
    contact: toView({ _id: before?._id ?? _id, userId, nameKey, name, email, createdAt: before?.createdAt ?? now, updatedAt: now }),
    previous: before?.email ?? null,
  };
}

export async function deleteContact(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  return (await collections(db).contacts.deleteOne({ _id: id, userId })).deletedCount > 0;
}
