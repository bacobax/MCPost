import { MongoServerError, type Db, type Filter, type ObjectId } from 'mongodb';
import { collections, type FolderCursor, type ThreadDoc, type ThreadMessageDoc } from '../db/collections.js';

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

/** The mailbox of one of the user's threads, its status and where to resume from. */
export function findThreadWatch(
  db: Db,
  userId: ObjectId,
  id: ObjectId,
): Promise<Pick<ThreadDoc, '_id' | 'mailboxId' | 'status' | 'resumeFrom'> | null> {
  return collections(db).threads.findOne({ _id: id, userId }, { projection: { mailboxId: 1, status: 1, resumeFrom: 1 } });
}

export async function setResumeFrom(db: Db, userId: ObjectId, id: ObjectId, resumeFrom: FolderCursor[]): Promise<void> {
  await collections(db).threads.updateOne({ _id: id, userId, status: 'active' }, { $set: { resumeFrom } });
}

export async function clearResumeFrom(db: Db, userId: ObjectId, id: ObjectId): Promise<void> {
  await collections(db).threads.updateOne({ _id: id, userId }, { $unset: { resumeFrom: '' } });
}

export async function hasActiveThread(db: Db, userId: ObjectId, mailboxId: ObjectId): Promise<boolean> {
  return (await collections(db).threads.countDocuments({ userId, mailboxId, status: 'active' }, { limit: 1 })) > 0;
}

/** Every mailbox with something to watch. For startup only: the one query not scoped to a user. */
export async function listWatchedMailboxes(db: Db): Promise<Array<{ userId: ObjectId; mailboxId: ObjectId }>> {
  const rows = await collections(db)
    .threads.aggregate<{ _id: { userId: ObjectId; mailboxId: ObjectId } }>([
      { $match: { status: 'active' } },
      { $group: { _id: { userId: '$userId', mailboxId: '$mailboxId' } } },
    ])
    .toArray();
  return rows.map((r) => r._id);
}

/** false = not this user's thread. The thread goes first, so its messages are never visible without it. */
export async function deleteThread(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  const c = collections(db);
  const res = await c.threads.deleteOne({ _id: id, userId });
  if (res.deletedCount === 0) return false;
  await c.threadMessages.deleteMany({ userId, threadId: id });
  return true;
}

/** The active threads of a mailbox that a new message with these ids could belong to (SPEC §6.3). */
export function findThreadsForMessage(
  db: Db,
  userId: ObjectId,
  mailboxId: ObjectId,
  ids: { messageIds: string[]; gmThreadId: string | null },
): Promise<ThreadDoc[]> {
  const any: Filter<ThreadDoc>[] = [];
  if (ids.messageIds.length > 0) any.push({ knownMessageIds: { $in: ids.messageIds } });
  if (ids.gmThreadId) any.push({ gmThreadId: ids.gmThreadId });
  if (any.length === 0) return Promise.resolve([]);
  return collections(db).threads.find({ userId, mailboxId, status: 'active', $or: any }, { sort: { createdAt: 1, _id: 1 } }).toArray();
}

export const MAX_STORED_MESSAGES = 200;
const MAX_STORED_IDS = 500;
const MAX_STORED_PARTICIPANTS = 100;

const addressOf = (person: string) => (/<([^<>]*)>\s*$/.exec(person)?.[1] ?? person).trim().toLowerCase();

/** The people of a conversation, each address once, in order of appearance. */
export function mergeParticipants(known: string[], more: string[]): string[] {
  const out = new Map<string, string>();
  for (const person of [...known, ...more]) {
    const address = addressOf(person);
    if (address && !out.has(address) && out.size < MAX_STORED_PARTICIPANTS) out.set(address, person);
  }
  return [...out.values()];
}

/**
 * Adds a new message to a thread and marks it unread. Safe to repeat: false = the thread already has
 * the message, or is no longer active. No transaction: the message is stored first and the count is
 * taken from what is stored, so reading the message again finishes an interrupted write.
 */
export async function addThreadMessage(
  db: Db,
  thread: ThreadDoc,
  message: ThreadMessageDoc,
  ids: string[],
): Promise<boolean> {
  const c = collections(db);
  const { _id: threadId, userId, mailboxId } = thread;
  const mine = { userId, threadId };
  const same = message.messageId !== null ? { messageId: message.messageId } : { messageId: null, folder: message.folder, uid: message.uid };

  let repeat = (await c.threadMessages.countDocuments({ ...mine, ...same }, { limit: 1 })) > 0;
  if (!repeat) {
    // A full thread keeps the newest: something older than all of them would be dropped again at once.
    if (thread.messageCount >= MAX_STORED_MESSAGES && message.date) {
      const oldest = await c.threadMessages.findOne(mine, { sort: { date: 1, _id: 1 }, projection: { date: 1 } });
      if (oldest?.date && message.date < oldest.date) return false;
    }
    try {
      await c.threadMessages.insertOne(message);
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
      repeat = true;
    }
  }

  const stored = await c.threadMessages.countDocuments(mine);
  if (repeat && thread.messageCount >= Math.min(stored, MAX_STORED_MESSAGES)) return false;
  if (stored > MAX_STORED_MESSAGES) {
    const drop = await c.threadMessages
      .find(mine, { sort: { date: 1, _id: 1 }, limit: stored - MAX_STORED_MESSAGES, projection: { _id: 1 } })
      .toArray();
    await c.threadMessages.deleteMany({ ...mine, _id: { $in: drop.map((d) => d._id) } });
  }

  // An id another thread of the mailbox holds stays with that thread (the index is unique).
  const taken = new Set(
    (await c.threads.find({ userId, mailboxId, _id: { $ne: threadId }, knownMessageIds: { $in: ids } }, { projection: { knownMessageIds: 1 } }).toArray())
      .flatMap((t) => t.knownMessageIds),
  );
  const room = Math.max(0, MAX_STORED_IDS - thread.knownMessageIds.length);
  const fresh = ids.filter((id) => !taken.has(id) && !thread.knownMessageIds.includes(id)).slice(0, room);

  const write = (newIds: string[]) =>
    c.threads.updateOne(
      { _id: threadId, userId, status: 'active' },
      {
        $set: {
          messageCount: Math.min(stored, MAX_STORED_MESSAGES),
          unread: true,
          updatedAt: new Date(),
          participants: mergeParticipants(thread.participants, [...message.from, ...message.to, ...message.cc]),
        },
        $max: { lastActivityAt: message.date ?? new Date() },
        ...(newIds.length > 0 ? { $addToSet: { knownMessageIds: { $each: newIds } } } : {}),
      },
    );
  let res;
  try {
    res = await write(fresh);
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    res = await write([]); // another thread took one of the ids in the meantime
  }
  if (res.matchedCount > 0) return true;
  // Untracked, paused or its mailbox removed meanwhile: don't leave the message behind.
  await c.threadMessages.deleteOne({ _id: message._id, userId });
  return false;
}
