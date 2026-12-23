import type { FastifyBaseLogger } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import type { ThreadDoc, ThreadMessageDoc } from '../db/collections.js';
import { AppError } from '../lib/errors.js';
import { getProvider, watchFolders } from '../providers/index.js';
import { listCursors, rewind } from '../repositories/watch-state.js';
import type { FolderCursor } from '../db/collections.js';
import {
  deleteThread,
  clearResumeFrom,
  findThreadByIds,
  findThreadWatch,
  mergeParticipants,
  setResumeFrom,
  findThreadWithMessages,
  insertThread,
  listThreads,
  toThreadSummary,
  updateThread,
  type ThreadFilter,
  type ThreadMessageView,
  type ThreadSummary,
} from '../repositories/threads.js';
import type { MailboxService } from './mailboxes.js';
import type { ThreadHeader, ThreadSession, ThreadSource } from './thread-source.js';
import type { Watcher } from './watcher.js';

/**
 * Tracked threads — SPEC §6.1 to §6.3, §6.5. A conversation is found by Message-ID, In-Reply-To and
 * References (and Gmail's own thread id). NEVER by subject.
 */

/** A message of a conversation that is read but not stored. */
export interface ConversationMessage {
  folder: string;
  uid: number;
  messageId: string | null;
  inReplyTo: string | null;
  from: string[];
  to: string[];
  cc: string[];
  date: string | null;
  subject: string;
  text: string;
}

export interface ConversationView {
  mailboxId: string;
  subject: string;
  participants: string[];
  /** Messages found; `messages` holds the newest of them, oldest first. */
  total: number;
  messages: ConversationMessage[];
}

export interface ThreadService {
  /** The conversation around one message, read from the provider. Stores and watches nothing. */
  read(userId: ObjectId, mailboxId: ObjectId, opts: { folder: string; uid: number; limit: number }): Promise<ConversationView>;
  /** created = false: the conversation was already tracked, and is returned as it is. */
  track(userId: ObjectId, mailboxId: ObjectId, messageId: string): Promise<{ thread: ThreadSummary; created: boolean }>;
  list(userId: ObjectId, filter: ThreadFilter): Promise<ThreadSummary[]>;
  get(userId: ObjectId, id: ObjectId): Promise<ThreadSummary & { messages: ThreadMessageView[] }>;
  update(userId: ObjectId, id: ObjectId, set: { status?: 'active' | 'paused' | undefined; unread?: false | undefined }): Promise<ThreadSummary>;
  remove(userId: ObjectId, id: ObjectId): Promise<void>;
}

/** What may be searched for. No quotes or backslashes, so an id can't change the IMAP command. */
export const MESSAGE_ID = /^<[^<>\s"\\]{1,500}>$/;

export const MAX_THREAD_MESSAGES = 200;
const MAX_KNOWN_IDS = 500;
const MAX_ROUNDS = 10;

const idsOf = (h: ThreadHeader) => [h.messageId, h.inReplyTo, ...h.references].filter((v): v is string => v !== null && MESSAGE_ID.test(v));

interface Found {
  folder: string;
  header: ThreadHeader;
}

interface Conversation {
  gmThreadId: string | null;
  knownIds: string[];
  messages: Found[];
}

/** At most MAX_THREAD_MESSAGES, with the flagged one always among them. */
function cap(found: Found[], messageId: string): Found[] {
  if (found.length <= MAX_THREAD_MESSAGES) return found;
  const flagged = found.find((f) => f.header.messageId === messageId)!;
  return [flagged, ...found.filter((f) => f !== flagged).slice(-(MAX_THREAD_MESSAGES - 1))];
}

/** A conversation being collected. */
interface Walk {
  known: Set<string>;
  /** Keyed by Message-ID, so a message that sits in two folders counts once. */
  found: Map<string, Found>;
  /** "folder:uid" of the messages already taken. */
  seen: Set<string>;
}

function take(walk: Walk, folder: string, header: ThreadHeader): string[] {
  walk.seen.add(`${folder}:${header.uid}`);
  const key = header.messageId ?? `${folder}:${header.uid}`;
  if (!walk.found.has(key)) walk.found.set(key, { folder, header });
  const fresh: string[] = [];
  for (const id of idsOf(header)) {
    if (walk.known.has(id) || walk.known.size >= MAX_KNOWN_IDS) continue;
    walk.known.add(id);
    fresh.push(id);
  }
  return fresh;
}

/**
 * Walks the headers in both directions from the ids in `frontier`: to ancestors (what the messages
 * reference) and to replies (messages that reference a known id), until nothing new turns up.
 */
async function expand(
  session: ThreadSession,
  folders: string[],
  walk: Walk,
  frontier: string[],
  messageId: string,
): Promise<void> {
  for (let round = 0; round < MAX_ROUNDS && frontier.length > 0 && walk.found.size < MAX_THREAD_MESSAGES; round++) {
    const next: string[] = [];
    for (const folder of folders) {
      const uids = (await session.searchByIds(folder, frontier)).filter((uid) => !walk.seen.has(`${folder}:${uid}`));
      // Every match is read (headers only): cutting the list here could drop the flagged message itself.
      const headers = await session.headers(folder, uids);
      // The flagged message first, so its ancestors are kept even if the id list fills up.
      headers.sort((a, b) => Number(b.messageId === messageId) - Number(a.messageId === messageId));
      for (const header of headers) {
        // SEARCH matches substrings: a message belongs only if one of its ids is exactly a known one.
        if (header.draft || !idsOf(header).some((id) => walk.known.has(id))) continue;
        next.push(...take(walk, folder, header));
      }
    }
    frontier = next;
  }
}

const result = (walk: Walk, gmThreadId: string | null, messageId: string): Conversation => ({
  gmThreadId,
  knownIds: [...walk.known],
  messages: cap([...walk.found.values()], messageId),
});

/**
 * Gmail: find the flagged message in \All, take everything with its X-GM-THRID, then add what is
 * linked by headers, because Gmail can put a reply in another thread (§6.3 counts both).
 * null = the mailbox can't do it that way (no thread id) or the message isn't in \All.
 */
async function nativeConversation(session: ThreadSession, all: string, messageId: string): Promise<Conversation | null> {
  const hits = await session.headers(all, await session.searchByMessageId(all, messageId));
  const flagged = hits.find((h) => h.messageId === messageId && !h.draft);
  if (!flagged?.gmThreadId) return null;

  const uids = await session.searchByGmThread(all, flagged.gmThreadId);
  const newest = uids.slice(-MAX_THREAD_MESSAGES);
  if (!newest.includes(flagged.uid)) newest.splice(0, 1, flagged.uid);

  const walk: Walk = { known: new Set([messageId]), found: new Map(), seen: new Set() };
  for (const header of await session.headers(all, newest)) {
    if (!header.draft) take(walk, all, header);
  }
  try {
    await expand(session, [all], walk, [...walk.known], messageId);
  } catch (err) {
    // Gmail's own grouping is already a good answer: don't fail tracking because the extra search did.
    if (!(err instanceof AppError)) throw err;
  }
  return result(walk, flagged.gmThreadId, messageId);
}

/** Elsewhere: the header walk alone, from the flagged message. null if that message isn't there. */
async function walkConversation(session: ThreadSession, folders: string[], messageId: string): Promise<Conversation | null> {
  const walk: Walk = { known: new Set([messageId]), found: new Map(), seen: new Set() };
  await expand(session, folders, walk, [messageId], messageId);
  // Only replies to it were found: the message the user flagged is not in this mailbox.
  if (![...walk.found.values()].some((f) => f.header.messageId === messageId)) return null;
  return result(walk, null, messageId);
}

/** The bodies of the given messages, one FETCH per folder. */
async function loadMessages(session: ThreadSession, found: Found[]) {
  const messages: Array<Omit<ThreadMessageDoc, '_id' | 'threadId' | 'userId' | 'mailboxId'>> = [];
  for (const folder of new Set(found.map((m) => m.folder))) {
    const inFolder = found.filter((m) => m.folder === folder);
    for (const content of await session.contents(folder, inFolder.map((m) => m.header.uid))) {
      const header = inFolder.find((m) => m.header.uid === content.uid)?.header;
      if (!header) continue;
      const { uid, ...rest } = content;
      messages.push({ ...rest, uid, folder, messageId: header.messageId, inReplyTo: header.inReplyTo, references: header.references });
    }
  }
  return messages.sort((a, b) => (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0));
}

export function createThreadService(
  db: Db,
  mailboxes: MailboxService,
  source: ThreadSource,
  watcher: Watcher,
  log: FastifyBaseLogger,
): ThreadService {
  const notFound = () => new AppError(404, 'not_found', 'Thread not found');

  return {
    async read(userId, mailboxId, { folder, uid, limit }) {
      const creds = await mailboxes.credentials(userId, mailboxId);
      if (!creds) throw new AppError(404, 'not_found', 'Mailbox not found');
      const provider = getProvider(creds.provider);

      const loaded = await source.open({ provider, address: creds.address, password: creds.password }, async (session) => {
        let header: ThreadHeader | undefined;
        try {
          [header] = await session.headers(folder, [uid]);
        } catch (err) {
          const e = err as { mailboxMissing?: boolean; serverResponseCode?: unknown };
          if (e.mailboxMissing || e.serverResponseCode === 'NONEXISTENT') {
            throw new AppError(404, 'folder_not_found', 'That folder does not exist in this mailbox');
          }
          throw err;
        }
        if (!header) return null;

        const alone: Found[] = [{ folder, header }];
        const id = header.messageId;
        let found = alone;
        // Without a usable Message-ID there is nothing to link by.
        if (id && MESSAGE_ID.test(id)) {
          const { all, sent } = await session.folders();
          const native = provider.nativeThreads && all ? await nativeConversation(session, all, id) : null;
          // The message's own folder is walked too: it may be neither INBOX nor Sent.
          const folders = [...new Set(['INBOX', ...(sent ? [sent] : []), folder])];
          found = (native ?? (await walkConversation(session, folders, id)))?.messages ?? alone;
        }

        // The newest, always with the one asked about.
        const isAsked = (f: Found) => (f.folder === folder && f.header.uid === uid) || (id !== null && f.header.messageId === id);
        const byDate = [...found].sort((a, b) => (a.header.date?.getTime() ?? 0) - (b.header.date?.getTime() ?? 0));
        let newest = byDate.slice(-limit);
        const asked = byDate.find(isAsked);
        if (asked && !newest.includes(asked)) newest = [asked, ...newest.slice(1)];
        return { total: found.length, messages: await loadMessages(session, newest) };
      });

      if (!loaded) throw new AppError(404, 'not_found', 'Message not found');
      return {
        mailboxId: mailboxId.toHexString(),
        subject: loaded.messages[0]?.subject ?? '',
        participants: mergeParticipants([], loaded.messages.flatMap((m) => [...m.from, ...m.to, ...m.cc])),
        total: loaded.total,
        messages: loaded.messages.map(({ references: _references, date, ...m }) => ({ ...m, date: date?.toISOString() ?? null })),
      };
    },

    async track(userId, mailboxId, messageId) {
      const creds = await mailboxes.credentials(userId, mailboxId);
      if (!creds) throw new AppError(404, 'not_found', 'Mailbox not found');
      // Before any connection: a conversation that is already tracked costs no IMAP login.
      const tracked = await findThreadByIds(db, userId, mailboxId, { messageIds: [messageId] });
      if (tracked) {
        await watcher.sync(userId, mailboxId);
        return { thread: tracked, created: false };
      }

      const provider = getProvider(creds.provider);
      const access = { provider, address: creds.address, password: creds.password };

      // Where each watched folder ends BEFORE the search: the watcher reads on from there, so nothing
      // that arrives while the conversation is being fetched is missed.
      const baseline: FolderCursor[] = [];
      const loaded = await source.open(access, async (session) => {
        const found = await session.folders();
        const { all, sent } = found;
        for (const folder of watchFolders(provider, found)) {
          const { uidValidity, uidNext } = await session.state(folder);
          baseline.push({ folder, uidValidity, lastUid: uidNext - 1, scannedAt: new Date() });
        }
        const native = provider.nativeThreads && all ? await nativeConversation(session, all, messageId) : null;
        const conversation = native ?? (await walkConversation(session, sent ? ['INBOX', sent] : ['INBOX'], messageId));
        if (!conversation) return null;

        // It may be tracked under another of its ids: no need to download the bodies then.
        const existing = await findThreadByIds(db, userId, mailboxId, {
          messageIds: conversation.knownIds,
          gmThreadId: conversation.gmThreadId,
        });
        if (existing) return { existing };

        const messages = await loadMessages(session, conversation.messages);
        return { conversation, messages };
      });

      if (!loaded) throw new AppError(404, 'not_found', 'Message not found in this mailbox');
      if ('existing' in loaded) return { thread: loaded.existing, created: false };

      const { conversation, messages } = loaded;
      const now = new Date();
      const thread: ThreadDoc = {
        _id: new ObjectId(),
        userId,
        mailboxId,
        subject: messages[0]?.subject ?? '',
        participants: mergeParticipants([], messages.flatMap((m) => [...m.from, ...m.to, ...m.cc])),
        gmThreadId: conversation.gmThreadId,
        knownMessageIds: conversation.knownIds,
        status: 'active',
        unread: false, // the user has just flagged it; new mail (the watcher) marks it unread
        messageCount: messages.length,
        lastActivityAt: messages.at(-1)?.date ?? now,
        createdAt: now,
        updatedAt: now,
      };
      const docs = messages.map((m) => ({ _id: new ObjectId(), threadId: thread._id, userId, mailboxId, ...m }));

      const stored = await insertThread(db, thread, docs);
      if (stored === 'mailbox_gone') throw new AppError(404, 'not_found', 'Mailbox not found');
      if (stored === 'duplicate') {
        // Another request tracked the same conversation in the meantime.
        const winner = await findThreadByIds(db, userId, mailboxId, { messageIds: conversation.knownIds, gmThreadId: conversation.gmThreadId });
        if (!winner) throw new AppError(409, 'conflict', 'This conversation changed while it was being tracked: try again');
        return { thread: winner, created: false };
      }
      log.info({ userId: userId.toHexString(), threadId: thread._id.toHexString(), messages: docs.length }, 'thread tracked');
      await rewind(db, userId, mailboxId, baseline);
      await watcher.sync(userId, mailboxId);
      return { thread: toThreadSummary(thread), created: true };
    },

    list: (userId, filter) => listThreads(db, userId, filter),

    async get(userId, id) {
      const thread = await findThreadWithMessages(db, userId, id);
      if (!thread) throw notFound();
      return thread;
    },

    async update(userId, id, set) {
      const before = await findThreadWatch(db, userId, id);
      if (!before) throw notFound();
      // Read before pausing: what arrives from here on is read again when the thread is resumed.
      if (set.status === 'paused' && before.status === 'active') {
        const cursors = await listCursors(db, userId, before.mailboxId);
        await setResumeFrom(db, userId, id, cursors.map(({ folder, uidValidity, lastUid, scannedAt }) => ({ folder, uidValidity, lastUid, scannedAt })));
      }
      const thread = await updateThread(db, userId, id, set);
      if (!thread) throw notFound();
      if (set.status === 'active' && before.resumeFrom) {
        await rewind(db, userId, before.mailboxId, before.resumeFrom);
        await clearResumeFrom(db, userId, id);
      }
      if (set.status !== undefined) await watcher.sync(userId, before.mailboxId);
      return thread;
    },

    async remove(userId, id) {
      const before = await findThreadWatch(db, userId, id);
      if (!before || !(await deleteThread(db, userId, id))) throw notFound();
      await watcher.sync(userId, before.mailboxId);
    },
  };
}
