import { MongoServerError, type Db, type Filter, type ObjectId } from 'mongodb';
import { collections, type ThreadDoc, type ThreadMessageDoc } from '../db/collections.js';

/**
 * Tracked threads — SPEC §6. Every query is filtered by `userId`: another user's thread is just not found.
 */

export interface ThreadSummary {
  id: string;
  mailboxId: string;
  subject: string;
  participants: string[];
  status: 'active' | 'paused';
  unread: boolean;
  messageCount: number;
  lastActivityAt: string;
}

export interface ThreadMessageView {
  messageId: string | null;
  from: string[];
  to: string[];
  cc: string[];
  date: string | null;
  subject: string;
  text: string;
  folder: string;
}

const SUMMARY_PROJECTION = {
  mailboxId: 1,
  subject: 1,
  participants: 1,
  status: 1,
  unread: 1,
  messageCount: 1,
  lastActivityAt: 1,
} as const;

type SummaryDoc = Pick<ThreadDoc, '_id' | keyof typeof SUMMARY_PROJECTION>;

export function toThreadSummary(d: SummaryDoc): ThreadSummary {
  return {
    id: d._id.toHexString(),
    mailboxId: d.mailboxId.toHexString(),
    subject: d.subject,
    participants: d.participants,
    status: d.status,
    unread: d.unread,
    messageCount: d.messageCount,
    lastActivityAt: d.lastActivityAt.toISOString(),
  };
}

/** The thread of this mailbox that already holds one of these Message-IDs, or has this Gmail thread id. */
export async function findThreadByIds(
  db: Db,
  userId: ObjectId,
  mailboxId: ObjectId,
  ids: { messageIds: string[]; gmThreadId?: string | null },
): Promise<ThreadSummary | null> {
  const any: Filter<ThreadDoc>[] = [{ knownMessageIds: { $in: ids.messageIds } }];
  if (ids.gmThreadId) any.push({ gmThreadId: ids.gmThreadId });
  const doc = await collections(db).threads.findOne({ userId, mailboxId, $or: any }, { projection: SUMMARY_PROJECTION });
  return doc ? toThreadSummary(doc) : null;
}

/**
 * Stores a new thread: the messages first, then the thread document in one write, so a thread is never
 * seen half-filled. 'duplicate' = a thread of this mailbox already has one of the ids; 'mailbox_gone' =
 * the mailbox was removed while the conversation was being fetched. Nothing is kept in either case.
 */
export async function insertThread(
  db: Db,
  thread: ThreadDoc,
  messages: ThreadMessageDoc[],
): Promise<'stored' | 'duplicate' | 'mailbox_gone'> {
  const c = collections(db);
  const { _id, userId, mailboxId } = thread;
  const discard = async () => {
    await c.threads.deleteOne({ _id, userId });
    await c.threadMessages.deleteMany({ userId, threadId: _id });
  };
  try {
    if (messages.length > 0) await c.threadMessages.insertMany(messages);
    await c.threads.insertOne(thread);
    // Checked AFTER the insert: deleteMailbox removes the mailbox document before its threads, so a
    // removal is either seen here or comes later and takes this thread with it.
    if ((await c.mailboxes.countDocuments({ _id: mailboxId, userId }, { limit: 1 })) > 0) return 'stored';
    await discard();
    return 'mailbox_gone';
  } catch (err) {
    await discard().catch(() => {});
    if (err instanceof MongoServerError && err.code === 11000) return 'duplicate';
    throw err;
  }
}

export interface ThreadFilter {
  mailboxId?: ObjectId | undefined;
  updatedSince?: Date | undefined;
  unreadOnly?: boolean | undefined;
  status?: 'active' | 'paused' | undefined;
}

/** Most recent activity first. */
export async function listThreads(db: Db, userId: ObjectId, f: ThreadFilter): Promise<ThreadSummary[]> {
  const docs = await collections(db)
    .threads.find(
      {
        userId,
        ...(f.mailboxId ? { mailboxId: f.mailboxId } : {}),
        ...(f.updatedSince ? { updatedAt: { $gt: f.updatedSince } } : {}),
        ...(f.unreadOnly ? { unread: true } : {}),
        ...(f.status ? { status: f.status } : {}),
      },
      { projection: SUMMARY_PROJECTION, sort: { lastActivityAt: -1, _id: -1 }, limit: 500 },
    )
    .toArray();
  return docs.map(toThreadSummary);
}

/** The thread with its messages, oldest first. null = not this user's thread. */
export async function findThreadWithMessages(
  db: Db,
  userId: ObjectId,
  id: ObjectId,
): Promise<(ThreadSummary & { messages: ThreadMessageView[] }) | null> {
  const c = collections(db);
  const doc = await c.threads.findOne({ _id: id, userId }, { projection: SUMMARY_PROJECTION });
  if (!doc) return null;
  const messages = await c.threadMessages.find({ userId, threadId: id }, { sort: { date: 1, _id: 1 } }).toArray();
  return {
    ...toThreadSummary(doc),
    messages: messages.map((m) => ({
      messageId: m.messageId,
      from: m.from,
      to: m.to,
      cc: m.cc,
      date: m.date?.toISOString() ?? null,
      subject: m.subject,
      text: m.text,
      folder: m.folder,
    })),
  };
}

export async function updateThread(
  db: Db,
  userId: ObjectId,
  id: ObjectId,
  set: { status?: 'active' | 'paused' | undefined; unread?: false | undefined },
): Promise<ThreadSummary | null> {
  const doc = await collections(db).threads.findOneAndUpdate(
    { _id: id, userId },
    {
      $set: {
        ...(set.status !== undefined ? { status: set.status } : {}),
        ...(set.unread !== undefined ? { unread: set.unread } : {}),
      },
    },
    { returnDocument: 'after', projection: SUMMARY_PROJECTION },
  );
  return doc ? toThreadSummary(doc) : null;
}

/** false = not this user's thread. The thread goes first, so its messages are never visible without it. */
export async function deleteThread(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  const c = collections(db);
  const res = await c.threads.deleteOne({ _id: id, userId });
  if (res.deletedCount === 0) return false;
  await c.threadMessages.deleteMany({ userId, threadId: id });
  return true;
}
