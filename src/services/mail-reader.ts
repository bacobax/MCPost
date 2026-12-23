import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { AppError } from '../lib/errors.js';
import type { MailProvider } from '../providers/index.js';
import { inFolder, search as searchUids } from './imap.js';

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

export interface MessageHead {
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

/** A message in a list or a search result. */
export interface MessageSummary extends MessageHead {
  /** The first words of the text, to sort through mail without opening it. Untrusted input (SPEC §8.1). */
  preview: string;
}

export interface Attachment {
  /** Its place in the message's attachment list: how it is asked for. */
  index: number;
  filename: string | null;
  contentType: string;
  size: number;
}

/** An attachment with its bytes; `data` is null when it is too large to hand over. */
export interface AttachmentFile extends Attachment {
  data: Buffer | null;
}

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface MessageFull extends MessageHead {
  /** Where the sender asks replies to go; empty = to the sender. */
  replyTo: string[];
  inReplyTo: string | null;
  references: string[];
  /** Plain text. HTML-only mail is converted. Untrusted input (SPEC §8.1). */
  text: string;
  attachments: Attachment[];
}

export interface MailFolder {
  path: string;
  name: string;
  /** IMAP SPECIAL-USE, e.g. \Sent; null for an ordinary folder. */
  specialUse: string | null;
}

export interface SearchCriteria {
  /** Every one must appear somewhere in the message (headers or text). */
  words: string[];
  from?: string | undefined;
  to?: string | undefined;
  subject?: string | undefined;
  /** Received on or after this day. */
  since?: Date | undefined;
  /** Received before this day. */
  before?: Date | undefined;
  unread: boolean;
}

export interface SearchResult {
  /** The newest matches, newest first. */
  items: MessageSummary[];
  /** Matches in the folders searched, also the ones not returned. */
  total: number;
  /** true = not every folder could be searched. */
  truncated: boolean;
}

export interface MessageRef {
  folder: string;
  uid: number;
}

export type ReadOutcome = MessageFull | 'not_found' | 'folder_not_found';

export interface MailReader {
  /** Newest first. */
  list(access: MailAccess, opts: { folder: string; limit: number; unread: boolean }): Promise<MessageSummary[]>;
  /** Without a folder: the whole mailbox except Drafts, Trash and Spam. */
  search(access: MailAccess, opts: { folder?: string | undefined; criteria: SearchCriteria; limit: number }): Promise<SearchResult>;
  /** The folders that hold messages. */
  folders(access: MailAccess): Promise<MailFolder[]>;
  /** The References chain of the INBOX message with this Message-ID, or null if it isn't there (SPEC §5, replyTo). */
  findByMessageId(access: MailAccess, messageId: string): Promise<{ references: string[] } | null>;
  /** null = no such uid in that folder. */
  get(access: MailAccess, opts: { folder: string; uid: number; markSeen: boolean }): Promise<MessageFull | null>;
  /** Several messages over one login, in the order asked for. Never marks one read. */
  getMany(access: MailAccess, refs: MessageRef[]): Promise<ReadOutcome[]>;
  /** The attachments of one message with their bytes, or only the one asked for. null = no such message. */
  files(access: MailAccess, ref: MessageRef, only?: number): Promise<AttachmentFile[] | null>;
}

/** Up to this size a message is downloaded whole; above it only the headers and the text parts. */
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
/** Per text part of a large message. */
const MAX_PART_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;
const PREVIEW_BYTES = 8 * 1024;
export const PREVIEW_CHARS = 200;
/** Folders searched when none is named, and how long we keep starting new ones. */
const MAX_SEARCH_FOLDERS = 40;
/** Matches of one folder whose dates are compared to find the newest. */
const MAX_DATED_MATCHES = 1000;
const SEARCH_BUDGET_MS = 20_000;
/** Not part of "my mail": left out of a search unless named. \Flagged is a second view of other folders. */
const NOT_SEARCHED = new Set(['\\Drafts', '\\Trash', '\\Junk', '\\All', '\\Flagged']);

const fmt = (a: MessageAddressObject) => (a.name ? `${a.name} <${a.address ?? ''}>` : (a.address ?? ''));
const fmtParsed = (a: AddressObject | AddressObject[] | undefined): string[] =>
  (Array.isArray(a) ? a : a ? [a] : []).flatMap((o) => o.value.map((v) => (v.name ? `${v.name} <${v.address ?? ''}>` : (v.address ?? ''))));

function headOf(folder: string, msg: FetchMessageObject): MessageHead {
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

const newestFirst = (a: MessageHead, b: MessageHead) => (b.date ?? '').localeCompare(a.date ?? '') || b.uid - a.uid;

/** Turns a raw RFC 822 message into the API shape. Exported for tests. */
export async function parseMessage(source: Buffer, base: Pick<MessageHead, 'folder' | 'uid' | 'seen'>): Promise<MessageFull> {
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
    replyTo: fmtParsed(p.replyTo),
    inReplyTo: p.inReplyTo ?? null,
    references: refs,
    // mailparser converts HTML-only mail to text.
    text: (p.text ?? '').slice(0, MAX_TEXT_CHARS),
    attachments: p.attachments.map((a, index) => ({ index, filename: a.filename ?? null, contentType: a.contentType, size: a.size })),
  };
}

/** One line: no quoted reply, no link targets, at most PREVIEW_CHARS. */
export function previewOf(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.startsWith('>'))
    .join(' ')
    .replace(/\[(?:https?|cid|mailto):[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PREVIEW_CHARS);
}

/** Uid → preview for some messages of the open folder, from the start of each body. One FETCH. */
async function previews(client: ImapFlow, uids: number[]): Promise<Map<number, string>> {
  const raw: Array<{ uid: number; source: Buffer }> = [];
  if (uids.length === 0) return new Map();
  for await (const msg of client.fetch(
    uids.join(','),
    { uid: true, headers: ['content-type', 'content-transfer-encoding'], bodyParts: [{ key: 'text', start: 0, maxLength: PREVIEW_BYTES }] },
    { uid: true },
  )) {
    const body = msg.bodyParts?.get('text');
    if (body) raw.push({ uid: msg.uid, source: Buffer.concat([msg.headers ?? Buffer.from('\r\n'), body]) });
  }
  const out = new Map<number, string>();
  for (const { uid, source } of raw) {
    try {
      out.set(uid, previewOf((await simpleParser(source)).text ?? ''));
    } catch {
      // A body cut in the middle can be unreadable: that message just has no preview.
    }
  }
  return out;
}

async function heads(client: ImapFlow, folder: string, uids: number[]): Promise<MessageHead[]> {
  const out: MessageHead[] = [];
  if (uids.length === 0) return out;
  for await (const msg of client.fetch(uids.join(','), { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true })) {
    out.push(headOf(folder, msg));
  }
  return out;
}

/**
 * The `limit` most recently received of some matches. Uids say when a message was filed in the folder,
 * not when it arrived (an archive, or imported mail), so the dates are asked for.
 */
async function newestReceived(client: ImapFlow, uids: number[], limit: number): Promise<number[]> {
  if (uids.length <= limit) return uids;
  const dated: Array<{ uid: number; at: number }> = [];
  for await (const msg of client.fetch(uids.slice(-MAX_DATED_MATCHES).join(','), { uid: true, internalDate: true }, { uid: true })) {
    dated.push({ uid: msg.uid, at: msg.internalDate ? new Date(msg.internalDate).getTime() : 0 });
  }
  return dated.sort((a, b) => b.at - a.at || b.uid - a.uid).slice(0, limit).map((m) => m.uid);
}

/**
 * The IMAP query for some criteria. IMAP ANDs its keys, but an object can name `text` only once:
 * each further word is nested in a one-element `or`, which imapflow writes out as the plain term.
 */
export function searchQuery(criteria: SearchCriteria): SearchObject {
  let words: SearchObject | undefined;
  for (const word of [...criteria.words].reverse()) words = { text: word, ...(words ? { or: [words] } : {}) };
  const query: SearchObject = {
    ...words,
    ...(criteria.from ? { from: criteria.from } : {}),
    ...(criteria.to ? { to: criteria.to } : {}),
    ...(criteria.subject ? { subject: criteria.subject } : {}),
    ...(criteria.since ? { since: criteria.since } : {}),
    ...(criteria.before ? { before: criteria.before } : {}),
    ...(criteria.unread ? { seen: false } : {}),
  };
  return Object.keys(query).length > 0 ? query : { all: true };
}

async function selectableFolders(client: ImapFlow) {
  return (await client.list()).filter((f) => !f.flags?.has('\\Noselect') && !f.flags?.has('\\NonExistent'));
}

/** Where to look when no folder is named: Gmail's All Mail, elsewhere every folder, INBOX and Sent first. */
async function searchFolders(client: ImapFlow, provider: MailProvider): Promise<{ paths: string[]; truncated: boolean }> {
  const all = await selectableFolders(client);
  const allMail = provider.nativeThreads ? all.find((f) => f.specialUse === '\\All') : undefined;
  if (allMail) return { paths: [allMail.path], truncated: false };
  const rank = (f: { path: string; specialUse?: string | undefined }) => (f.path.toUpperCase() === 'INBOX' ? 0 : f.specialUse === '\\Sent' ? 1 : 2);
  const paths = all
    .filter((f) => !NOT_SEARCHED.has(f.specialUse ?? ''))
    .sort((a, b) => rank(a) - rank(b))
    .map((f) => f.path);
  return { paths: paths.slice(0, MAX_SEARCH_FOLDERS), truncated: paths.length > MAX_SEARCH_FOLDERS };
}

/** Leaf parts of a message. An attached message counts as one file: its insides are not looked at. */
function leaves(node: MessageStructureObject): MessageStructureObject[] {
  if (node.type !== 'message/rfc822' && node.childNodes?.length) return node.childNodes.flatMap(leaves);
  return [node];
}

const token = (value: string | undefined, fallback: string) => (value && /^[\w.+-]+$/.test(value) ? value : fallback);

async function decodePart(node: MessageStructureObject, body: Buffer): Promise<string> {
  const type = node.type === 'text/html' ? 'text/html' : 'text/plain';
  const head =
    `Content-Type: ${type}; charset=${token(node.parameters?.['charset'], 'utf-8')}\r\n` +
    `Content-Transfer-Encoding: ${token(node.encoding, '7bit')}\r\n\r\n`;
  return (await simpleParser(Buffer.concat([Buffer.from(head), body]))).text ?? '';
}

/** A message too large to download: its headers, its text parts, and its attachments as the server describes them. */
async function readLarge(client: ImapFlow, base: MessageRef & { seen: boolean }): Promise<MessageFull | null> {
  const meta = await client.fetchOne(String(base.uid), { uid: true, headers: true, bodyStructure: true }, { uid: true });
  if (!meta || !meta.headers || !meta.bodyStructure) return null;
  const message = await parseMessage(meta.headers, base);

  const { chosen } = bodyParts(leaves(meta.bodyStructure));
  // A single-part message has no part number; its body is part 1.
  const number = (p: MessageStructureObject) => p.part ?? '1';

  let text = '';
  if (chosen.length > 0) {
    const fetched = await client.fetchOne(
      String(base.uid),
      { uid: true, bodyParts: chosen.map((p) => ({ key: number(p), start: 0, maxLength: MAX_PART_BYTES })) },
      { uid: true },
    );
    for (const part of chosen) {
      const body = fetched ? fetched.bodyParts?.get(number(part)) : undefined;
      if (body) text += `${text ? '\n' : ''}${await decodePart(part, body)}`;
    }
  }

  const attachments = attachmentParts(meta.bodyStructure).map((p, index) => describePart(p, index));
  return { ...message, text: text.slice(0, MAX_TEXT_CHARS), attachments };
}

/** The text parts that are the body of a message: the plain ones, else the HTML ones. */
function bodyParts(parts: MessageStructureObject[]) {
  const inline = (type: string) => parts.filter((p) => p.type === type && p.disposition !== 'attachment');
  const plain = inline('text/plain');
  const html = inline('text/html');
  return { chosen: plain.length > 0 ? plain : html, html };
}

/** The other leaf parts, in the order the attachment list of a large message has them. */
function attachmentParts(structure: MessageStructureObject): MessageStructureObject[] {
  const parts = leaves(structure);
  const { chosen, html } = bodyParts(parts);
  const isBody = new Set([...chosen, ...html]);
  return parts.filter((p) => !isBody.has(p));
}

const describePart = (p: MessageStructureObject, index: number): Attachment => ({
  index,
  filename: p.dispositionParameters?.['filename'] ?? p.parameters?.['name'] ?? null,
  contentType: p.type,
  // The server gives the encoded size. Base64 lines carry 57 bytes in every 78.
  size: p.encoding?.toLowerCase() === 'base64' ? Math.floor(((p.size ?? 0) * 57) / 78) : (p.size ?? 0),
});

async function decodeBytes(node: MessageStructureObject, body: Buffer): Promise<Buffer> {
  const head =
    'Content-Type: application/octet-stream\r\nContent-Disposition: attachment\r\n' +
    `Content-Transfer-Encoding: ${token(node.encoding, '7bit')}\r\n\r\n`;
  return (await simpleParser(Buffer.concat([Buffer.from(head), body]))).attachments[0]?.content ?? Buffer.alloc(0);
}

/** See MailReader.files. The list is the one reading the message gives, so an index means the same file. */
async function readFiles(client: ImapFlow, uid: number, only: number | undefined): Promise<AttachmentFile[] | null> {
  const head = await client.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
  if (!head) return null;
  const wanted = (index: number) => only === undefined || index === only;

  if ((head.size ?? 0) <= MAX_SOURCE_BYTES) {
    const full = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    if (!full || !full.source) return null;
    const parsed = await simpleParser(full.source);
    return parsed.attachments
      .map((a, index) => ({ index, filename: a.filename ?? null, contentType: a.contentType, size: a.size, data: a.size <= MAX_ATTACHMENT_BYTES ? a.content : null }))
      .filter((a) => wanted(a.index));
  }

  const meta = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
  if (!meta || !meta.bodyStructure) return null;
  const out: AttachmentFile[] = [];
  let total = 0;
  for (const [index, part] of attachmentParts(meta.bodyStructure).entries()) {
    if (!wanted(index)) continue;
    const described = describePart(part, index);
    let data: Buffer | null = null;
    // Bounded per file and in all, so one message can't fill the memory.
    if (described.size <= MAX_ATTACHMENT_BYTES && total + described.size <= 2 * MAX_ATTACHMENT_BYTES) {
      const number = part.part ?? '1';
      const fetched = await client.fetchOne(String(uid), { uid: true, bodyParts: [{ key: number }] }, { uid: true });
      const body = fetched ? fetched.bodyParts?.get(number) : undefined;
      if (body) {
        data = await decodeBytes(part, body);
        total += data.length;
      }
    }
    out.push({ ...described, size: data?.length ?? described.size, data });
  }
  return out;
}

/** One message of the open folder; null if there is no such uid. */
async function readOne(client: ImapFlow, folder: string, uid: number, markSeen: boolean): Promise<MessageFull | null> {
  const head = await client.fetchOne(String(uid), { uid: true, flags: true, size: true }, { uid: true });
  if (!head) return null;
  const seen = head.flags?.has('\\Seen') ?? false;
  const base = { folder, uid, seen: seen || markSeen };

  let message: MessageFull | null;
  if ((head.size ?? 0) > MAX_SOURCE_BYTES) {
    message = await readLarge(client, base);
  } else {
    // `source` is fetched with BODY.PEEK, so reading does not set \Seen by itself.
    const full = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    message = full && full.source ? await parseMessage(full.source, base) : null;
  }
  if (message && markSeen && !seen) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
  return message;
}

const isMissingFolder = (err: unknown) => {
  const e = err as { serverResponseCode?: unknown; mailboxMissing?: boolean } | null;
  return Boolean(e?.mailboxMissing) || e?.serverResponseCode === 'NONEXISTENT';
};

function mapError(err: unknown): AppError {
  const e = err as { authenticationFailed?: boolean; code?: unknown } | null;
  if (isMissingFolder(err)) {
    return new AppError(404, 'folder_not_found', 'That folder does not exist in this mailbox');
  }
  if (e?.authenticationFailed) {
    return new AppError(422, 'mailbox_login_failed', 'The provider refused the stored login: register the mailbox again', { protocol: 'imap' });
  }
  const reason = typeof e?.code === 'string' && /^[A-Za-z_]{2,40}$/.test(e.code) ? e.code : undefined;
  return new AppError(502, 'mail_server_unreachable', 'Could not read from the IMAP server', { protocol: 'imap', ...(reason ? { reason } : {}) });
}

async function withConnection<T>(access: MailAccess, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: access.provider.imap.host,
    port: access.provider.imap.port,
    secure: access.provider.imap.secure,
    auth: { user: access.provider.imapUser(access.address), pass: access.password },
    logger: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    return await fn(client);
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

async function withClient<T>(access: MailAccess, folder: string, readOnly: boolean, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  return withConnection(access, async (client) => {
    const lock = await client.getMailboxLock(folder, { readOnly });
    try {
      return await fn(client);
    } finally {
      lock.release();
    }
  });
}

export const imapMailReader: MailReader = {
  list: (access, { folder, limit, unread }) =>
    withClient(access, folder, true, async (client) => {
      const found = (await client.search(unread ? { seen: false } : { all: true }, { uid: true })) || [];
      const uids = found.slice(-limit); // highest uids are the newest
      const list = await heads(client, folder, uids);
      const text = await previews(client, uids);
      return list.sort(newestFirst).map((m) => ({ ...m, preview: text.get(m.uid) ?? '' }));
    }),

  search: (access, { folder, criteria, limit }) =>
    withConnection(access, async (client) => {
      const where = folder ? { paths: [folder], truncated: false } : await searchFolders(client, access.provider);
      // Gmail's All Mail holds drafts too.
      const query = folder ? searchQuery(criteria) : { ...searchQuery(criteria), draft: false };
      const deadline = Date.now() + SEARCH_BUDGET_MS;
      const found: MessageHead[] = [];
      let total = 0;
      let truncated = where.truncated;
      let lost = false;

      for (const path of where.paths) {
        if (Date.now() > deadline) {
          truncated = true;
          break;
        }
        try {
          await inFolder(client, path, async () => {
            const uids = await searchUids(client, query);
            const list = await heads(client, path, await newestReceived(client, uids, limit));
            total += uids.length;
            found.push(...list);
          });
        } catch (err) {
          // A connection lost on a slow folder: what was already found is still an answer.
          if (!client.usable && found.length > 0) {
            truncated = true;
            lost = true;
            break;
          }
          // One odd folder must not hide the others. Nothing found yet, or a named folder, is an error.
          if (where.paths.length === 1 || !client.usable) throw err;
          truncated = true;
        }
      }

      // The same message can sit in two folders (sent to oneself, or copied).
      const ids = new Set<string>();
      const newest = found
        .sort(newestFirst)
        .filter((m) => m.messageId === null || (!ids.has(m.messageId) && Boolean(ids.add(m.messageId))))
        .slice(0, limit);

      // Previews only for what is returned.
      const text = new Map<string, string>();
      for (const path of lost ? [] : new Set(newest.map((m) => m.folder))) {
        await inFolder(client, path, async () => {
          const uids = newest.filter((m) => m.folder === path).map((m) => m.uid);
          for (const [uid, preview] of await previews(client, uids)) text.set(`${path}:${uid}`, preview);
        });
      }
      return { items: newest.map((m) => ({ ...m, preview: text.get(`${m.folder}:${m.uid}`) ?? '' })), total, truncated };
    }),

  folders: (access) =>
    withConnection(access, async (client) =>
      (await selectableFolders(client)).map((f) => ({ path: f.path, name: f.name, specialUse: f.specialUse ?? null })),
    ),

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

  files: (access, { folder, uid }, only) => withClient(access, folder, true, (client) => readFiles(client, uid, only)),

  get: (access, { folder, uid, markSeen }) => withClient(access, folder, !markSeen, (client) => readOne(client, folder, uid, markSeen)),

  getMany: (access, refs) =>
    withConnection(access, async (client) => {
      const out: ReadOutcome[] = refs.map(() => 'not_found');
      for (const folder of new Set(refs.map((r) => r.folder))) {
        try {
          await inFolder(client, folder, async () => {
            for (const [i, ref] of refs.entries()) {
              if (ref.folder === folder) out[i] = (await readOne(client, folder, ref.uid, false)) ?? 'not_found';
            }
          });
        } catch (err) {
          if (!isMissingFolder(err)) throw err;
          for (const [i, ref] of refs.entries()) if (ref.folder === folder) out[i] = 'folder_not_found';
        }
      }
      return out;
    }),
};
