import { ImapFlow, type FetchMessageObject, type MessageAddressObject } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { AppError } from '../lib/errors.js';
import type { MailProvider } from '../providers/index.js';

/**
 * Reads mail over IMAP and parses it to plain data (SPEC §4). Nothing is changed on the server
 * unless `markSeen` is set. Like the login test, errors become fixed AppErrors: the provider's own
 * wording never reaches a response or a log.
 */

export interface MailAccess {
  provider: MailProvider;
  address: string;
  password: string;
}

export interface MessageSummary {
  folder: string;
  uid: number;
  messageId: string | null;
  from: string[];
  to: string[];
  cc: string[];
  subject: string;
  date: string | null;
  seen: boolean;
}

export interface Attachment {
  filename: string | null;
  contentType: string;
  size: number;
}

export interface MessageFull extends MessageSummary {
  inReplyTo: string | null;
  references: string[];
  /** Plain text. HTML-only mail is converted. Untrusted input (SPEC §8.1). */
  text: string;
  attachments: Attachment[];
}

export interface MailReader {
  /** Newest first. */
  list(access: MailAccess, opts: { folder: string; limit: number; unread: boolean }): Promise<MessageSummary[]>;
  /** The References chain of the INBOX message with this Message-ID, or null if it isn't there (SPEC §5, replyTo). */
  findByMessageId(access: MailAccess, messageId: string): Promise<{ references: string[] } | null>;
  /** null = no such uid in that folder. */
  get(access: MailAccess, opts: { folder: string; uid: number; markSeen: boolean }): Promise<MessageFull | null>;
}

const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;

const fmt = (a: MessageAddressObject) => (a.name ? `${a.name} <${a.address ?? ''}>` : (a.address ?? ''));
const fmtParsed = (a: AddressObject | AddressObject[] | undefined): string[] =>
  (Array.isArray(a) ? a : a ? [a] : []).flatMap((o) => o.value.map((v) => (v.name ? `${v.name} <${v.address ?? ''}>` : (v.address ?? ''))));

function summaryOf(folder: string, msg: FetchMessageObject): MessageSummary {
  const env = msg.envelope;
  return {
    folder,
    uid: msg.uid,
    messageId: env?.messageId ?? null,
    from: (env?.from ?? []).map(fmt),
    to: (env?.to ?? []).map(fmt),
    cc: (env?.cc ?? []).map(fmt),
    subject: env?.subject ?? '',
    date: (env?.date ?? msg.internalDate) ? new Date((env?.date ?? msg.internalDate) as Date).toISOString() : null,
    seen: msg.flags?.has('\\Seen') ?? false,
  };
}

/** Turns a raw RFC 822 message into the API shape. Exported for tests. */
export async function parseMessage(source: Buffer, base: Pick<MessageSummary, 'folder' | 'uid' | 'seen'>): Promise<MessageFull> {
  const p = await simpleParser(source);
  const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
  return {
    folder: base.folder,
    uid: base.uid,
    seen: base.seen,
    messageId: p.messageId ?? null,
    from: fmtParsed(p.from),
    to: fmtParsed(p.to),
    cc: fmtParsed(p.cc),
    subject: p.subject ?? '',
    date: p.date ? p.date.toISOString() : null,
    inReplyTo: p.inReplyTo ?? null,
    references: refs,
    // mailparser converts HTML-only mail to text.
    text: (p.text ?? '').slice(0, MAX_TEXT_CHARS),
    attachments: p.attachments.map((a) => ({ filename: a.filename ?? null, contentType: a.contentType, size: a.size })),
  };
}

function mapError(err: unknown): AppError {
  const e = err as { authenticationFailed?: boolean; code?: unknown; serverResponseCode?: unknown; mailboxMissing?: boolean } | null;
  if (e?.mailboxMissing || e?.serverResponseCode === 'NONEXISTENT') {
    return new AppError(404, 'folder_not_found', 'That folder does not exist in this mailbox');
  }
  if (e?.authenticationFailed) {
    return new AppError(422, 'mailbox_login_failed', 'The provider refused the stored login: register the mailbox again', { protocol: 'imap' });
  }
  const reason = typeof e?.code === 'string' && /^[A-Za-z_]{2,40}$/.test(e.code) ? e.code : undefined;
  return new AppError(502, 'mail_server_unreachable', 'Could not read from the IMAP server', { protocol: 'imap', ...(reason ? { reason } : {}) });
}

async function withClient<T>(access: MailAccess, folder: string, readOnly: boolean, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: access.provider.imap.host,
    port: access.provider.imap.port,
    secure: access.provider.imap.secure,
    auth: { user: access.address, pass: access.password },
    logger: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const lock = await client.getMailboxLock(folder, { readOnly });
    try {
      return await fn(client);
    } finally {
      lock.release();
    }
  } catch (err) {
    throw err instanceof AppError ? err : mapError(err);
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export const imapMailReader: MailReader = {
  list: (access, { folder, limit, unread }) =>
    withClient(access, folder, true, async (client) => {
      const found = (await client.search(unread ? { seen: false } : { all: true }, { uid: true })) || [];
      const uids = found.slice(-limit); // highest uids are the newest
      if (uids.length === 0) return [];
      const out: MessageSummary[] = [];
      for await (const msg of client.fetch(uids.join(','), { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true })) {
        out.push(summaryOf(folder, msg));
      }
      return out.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.uid - a.uid);
    }),

  findByMessageId: (access, messageId) =>
    withClient(access, 'INBOX', true, async (client) => {
      const found = (await client.search({ header: { 'message-id': messageId } }, { uid: true })) || [];
      const uid = found[found.length - 1];
      if (uid === undefined) return null;
      const msg = await client.fetchOne(String(uid), { uid: true, headers: ['references', 'in-reply-to'] }, { uid: true });
      if (!msg || !msg.headers) return { references: [] };
      const parsed = await simpleParser(Buffer.concat([msg.headers, Buffer.from('\r\n')]));
      const refs = Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : [];
      return { references: refs };
    }),

  get: (access, { folder, uid, markSeen }) =>
    withClient(access, folder, !markSeen, async (client) => {
      const head = await client.fetchOne(String(uid), { uid: true, flags: true, size: true }, { uid: true });
      if (!head) return null;
      if ((head.size ?? 0) > MAX_SOURCE_BYTES) {
        throw new AppError(413, 'message_too_large', 'This message is too large to read through the API');
      }
      // `source` is fetched with BODY.PEEK, so reading does not set \Seen by itself.
      const full = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!full || !full.source) return null;
      const seen = head.flags?.has('\\Seen') ?? false;
      if (markSeen && !seen) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      return parseMessage(full.source, { folder, uid, seen: seen || markSeen });
    }),
};
