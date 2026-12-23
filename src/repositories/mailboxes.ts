import type { Db, ObjectId } from 'mongodb';
import { collections, type MailboxDoc } from '../db/collections.js';
import type { ProviderId } from '../providers/index.js';

/**
 * Mailboxes — SPEC §3. Every query is filtered by `userId`: another user's mailbox is just not found.
 * Views never contain `credEnc`; the projection leaves it out so it is not even read.
 */

export interface MailboxView {
  id: string;
  provider: ProviderId;
  address: string;
  label: string | null;
  createdAt: string;
  /** true while the watcher holds a connection for this mailbox (set by the route). */
  watching: boolean;
}

type ViewDoc = Pick<MailboxDoc, '_id' | 'provider' | 'address' | 'label' | 'createdAt'>;

const VIEW_PROJECTION = { provider: 1, address: 1, label: 1, createdAt: 1 } as const;

export function toMailboxView(doc: ViewDoc): MailboxView {
  return {
    id: doc._id.toHexString(),
    provider: doc.provider,
    address: doc.address,
    label: doc.label,
    createdAt: doc.createdAt.toISOString(),
    watching: false,
  };
}

/** The user's mailboxes, oldest first. */
export async function listMailboxes(db: Db, userId: ObjectId): Promise<MailboxView[]> {
  const docs = await collections(db)
    .mailboxes.find({ userId }, { projection: VIEW_PROJECTION, sort: { createdAt: 1 } })
    .toArray();
  return docs.map(toMailboxView);
}

export async function mailboxAddressTaken(db: Db, userId: ObjectId, address: string): Promise<boolean> {
  return (await collections(db).mailboxes.countDocuments({ userId, address }, { limit: 1 })) > 0;
}

/** Inserts a mailbox. Throws a MongoServerError with code 11000 if this user already has the address. */
export async function insertMailbox(db: Db, doc: MailboxDoc): Promise<MailboxView> {
  await collections(db).mailboxes.insertOne(doc);
  return toMailboxView(doc);
}

/** For connecting to the provider only: the one place that reads `credEnc`. */
export async function findMailboxSecret(
  db: Db,
  userId: ObjectId,
  id: ObjectId,
): Promise<Pick<MailboxDoc, 'provider' | 'address' | 'credEnc'> | null> {
  return collections(db).mailboxes.findOne(
    { _id: id, userId },
    { projection: { provider: 1, address: 1, credEnc: 1 } },
  );
}

/**
 * Removes a mailbox and its stored credentials. Returns false if the user has no such mailbox.
 * Its drafts go too (local copies only: the provider's own \Drafts folder is left alone). Its tracked threads and their messages go too.
 * The watcher's cursors go too; the caller stops the watcher itself.
 */
export async function deleteMailbox(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  const c = collections(db);
  const res = await c.mailboxes.deleteOne({ _id: id, userId });
  if (res.deletedCount === 0) return false;
  await c.drafts.deleteMany({ userId, mailboxId: id });
  await c.draftFiles.deleteMany({ userId, mailboxId: id });
  await c.threads.deleteMany({ userId, mailboxId: id });
  await c.threadMessages.deleteMany({ userId, mailboxId: id });
  await c.watchState.deleteMany({ userId, mailboxId: id });
  return true;
}
