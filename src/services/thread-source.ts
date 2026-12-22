import type { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { AppError } from '../lib/errors.js';
import { parseMessage, type MailAccess } from './mail-reader.js';
import { findSpecialFolder, withImap } from './mail-writer.js';

/**
 * The IMAP operations thread tracking needs (SPEC §6.2), over ONE connection (providers limit how many
 * can be open). Which messages belong to a conversation is decided in src/services/threads.ts.
 * Nothing is changed on the server: folders are opened read-only and everything is fetched with PEEK.
 */

export interface ThreadHeader {
  uid: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  /** Gmail's X-GM-THRID; null elsewhere. */
  gmThreadId: string | null;
  draft: boolean;
}

export interface ThreadContent {
  uid: number;
  from: string[];
  to: string[];
  cc: string[];
  date: Date | null;
  subject: string;
  text: string;
}

export interface ThreadSession {
  /** Folders found through SPECIAL-USE (SPEC §2); null = the mailbox has none. */
  folders(): Promise<{ all: string | null; sent: string | null }>;
  /** UIDVALIDITY and the uid the next message will get. */
  state(folder: string): Promise<{ uidValidity: string; uidNext: number }>;
  /** Uids whose Message-ID contains the id (a substring match). */
  searchByMessageId(folder: string, messageId: string): Promise<number[]>;
  /** Uids whose Message-ID, In-Reply-To or References contains any of the ids (a substring match). */
  searchByIds(folder: string, ids: string[]): Promise<number[]>;
  searchByGmThread(folder: string, gmThreadId: string): Promise<number[]>;
  headers(folder: string, uids: number[]): Promise<ThreadHeader[]>;
  contents(folder: string, uids: number[]): Promise<ThreadContent[]>;
}

export interface ThreadSource {
  open<T>(access: MailAccess, fn: (session: ThreadSession) => Promise<T>): Promise<T>;
}

/** Enough for the text of any normal message; attachments past it are cut off, which is fine here. */
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 50_000;
/** Ids per SEARCH command: each becomes three OR terms. */
const SEARCH_BATCH = 10;

export async function inFolder<T>(client: ImapFlow, folder: string, fn: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/** imapflow answers false when the server refuses a SEARCH: that must not look like "no messages". */
export async function search(client: ImapFlow, query: Parameters<ImapFlow['search']>[0]): Promise<number[]> {
  const found = await client.search(query, { uid: true });
  if (!found) throw new AppError(502, 'mail_server_unreachable', 'The IMAP server did not answer a search', { protocol: 'imap' });
  return found;
}

const list = (value: string | string[] | undefined) => (Array.isArray(value) ? value : value ? [value] : []);

export function sessionFor(client: ImapFlow): ThreadSession {
  return {
    async folders() {
      return { all: await findSpecialFolder(client, '\\All'), sent: await findSpecialFolder(client, '\\Sent') };
    },

    async state(folder) {
      const s = await client.status(folder, { uidNext: true, uidValidity: true });
      if (!s || s.uidNext === undefined || s.uidValidity === undefined) {
        throw new AppError(502, 'mail_server_unreachable', 'The IMAP server did not describe a folder', { protocol: 'imap' });
      }
      return { uidValidity: String(s.uidValidity), uidNext: s.uidNext };
    },

    searchByMessageId: (folder, messageId) => inFolder(client, folder, () => search(client, { header: { 'message-id': messageId } })),

    searchByIds: (folder, ids) =>
      inFolder(client, folder, async () => {
        const out = new Set<number>();
        for (let i = 0; i < ids.length; i += SEARCH_BATCH) {
          const or = ids.slice(i, i + SEARCH_BATCH).flatMap((id) => [
            { header: { 'message-id': id } },
            { header: { 'in-reply-to': id } },
            { header: { references: id } },
          ]);
          for (const uid of await search(client, { or })) out.add(uid);
        }
        return [...out].sort((a, b) => a - b);
      }),

    searchByGmThread: (folder, gmThreadId) => inFolder(client, folder, () => search(client, { threadId: gmThreadId })),

    headers: (folder, uids) =>
      inFolder(client, folder, async () => {
        const out: ThreadHeader[] = [];
        if (uids.length === 0) return out;
        const raw: Array<{ uid: number; headers: Buffer; gmThreadId: string | null; draft: boolean }> = [];
        for await (const m of client.fetch(
          uids.join(','),
          { uid: true, flags: true, threadId: true, headers: ['message-id', 'in-reply-to', 'references'] },
          { uid: true },
        )) {
          raw.push({ uid: m.uid, headers: m.headers ?? Buffer.alloc(0), gmThreadId: m.threadId ?? null, draft: m.flags?.has('\\Draft') ?? false });
        }
        for (const r of raw) {
          const p = await simpleParser(Buffer.concat([r.headers, Buffer.from('\r\n')]));
          out.push({
            uid: r.uid,
            messageId: p.messageId ?? null,
            inReplyTo: p.inReplyTo ?? null,
            references: list(p.references),
            gmThreadId: r.gmThreadId,
            draft: r.draft,
          });
        }
        return out;
      }),

    contents: (folder, uids) =>
      inFolder(client, folder, async () => {
        const out: ThreadContent[] = [];
        if (uids.length === 0) return out;
        for await (const m of client.fetch(
          uids.join(','),
          { uid: true, internalDate: true, source: { start: 0, maxLength: MAX_FETCH_BYTES } },
          { uid: true },
        )) {
          if (!m.source) continue;
          // Parsing sends no IMAP command, so it is safe inside the fetch loop, and keeps one source in memory.
          const p = await parseMessage(m.source, { folder, uid: m.uid, seen: false });
          const date = p.date ?? (m.internalDate ? new Date(m.internalDate).toISOString() : null);
          out.push({
            uid: m.uid,
            from: p.from,
            to: p.to,
            cc: p.cc,
            date: date ? new Date(date) : null,
            subject: p.subject,
            text: p.text.slice(0, MAX_TEXT_CHARS),
          });
        }
        return out;
      }),
  };
}

export const imapThreadSource: ThreadSource = {
  open: (access, fn) => withImap(access, (client) => fn(sessionFor(client))),
};
