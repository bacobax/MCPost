import type { ObjectId } from 'mongodb';
import { safeName, safeType, type NewFile } from '../lib/files.js';
import { toObjectId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { getProvider } from '../providers/index.js';
import type { MailboxService } from './mailboxes.js';
import type { MailOrganizer, OrganizeAction, OrganizeOutcome } from './mail-organizer.js';
import type { MailAccess, MailFolder, MailReader, MessageFull, MessageRef, MessageSummary, ReadOutcome, SearchCriteria } from './mail-reader.js';

/** Reading mail — SPEC §4. Looks up the caller's mailbox (404 if not theirs) and asks the reader. */

export type MessageWithMailbox = MessageSummary & { mailboxId: string };
export type FullMessageWithMailbox = MessageFull & { mailboxId: string };

export type MailboxMessageRef = MessageRef & { mailboxId: string };

export interface SearchResponse {
  items: MessageWithMailbox[];
  total: number;
  truncated: boolean;
  errors: Array<{ mailboxId: string; error: string }>;
}

export interface OrganizeResponse {
  items: Array<MailboxMessageRef & { newFolder: string; newUid: number | null }>;
  errors: Array<MailboxMessageRef & { error: string }>;
}

export interface MessageService {
  /** Marks, archives, moves or trashes. Items and errors keep the order asked for. */
  organize(userId: ObjectId, refs: MailboxMessageRef[], action: OrganizeAction): Promise<OrganizeResponse>;
  /** Without a mailbox, all of them: one that fails lands in `errors`. */
  search(userId: ObjectId, opts: { mailboxId?: ObjectId | undefined; folder?: string | undefined; criteria: SearchCriteria; limit: number }): Promise<SearchResponse>;
  /** Items come in the order asked for; what could not be read is in `errors`. */
  getMany(userId: ObjectId, refs: MailboxMessageRef[]): Promise<{
    items: FullMessageWithMailbox[];
    errors: Array<MailboxMessageRef & { error: string }>;
  }>;
  folders(userId: ObjectId, mailboxId: ObjectId): Promise<MailFolder[]>;
  listAll(userId: ObjectId, opts: { limit: number; unread: boolean }): Promise<{
    items: MessageWithMailbox[];
    errors: Array<{ mailboxId: string; error: string }>;
  }>;
  list(userId: ObjectId, mailboxId: ObjectId, opts: { folder: string; limit: number; unread: boolean }): Promise<MessageWithMailbox[]>;
  get(userId: ObjectId, mailboxId: ObjectId, opts: { folder: string; uid: number; markSeen: boolean }): Promise<FullMessageWithMailbox>;
  /** One attachment of a message with its bytes. 413 when it is too large to hand over. */
  file(userId: ObjectId, mailboxId: ObjectId, ref: { folder: string; uid: number; index: number }): Promise<NewFile>;
  /** The newest message of INBOX in full; 404 if it is empty. */
  latest(userId: ObjectId, mailboxId: ObjectId): Promise<FullMessageWithMailbox>;
}

export function createMessageService(mailboxes: MailboxService, reader: MailReader, organizer: MailOrganizer): MessageService {
  async function accessFor(userId: ObjectId, mailboxId: ObjectId): Promise<MailAccess> {
    const creds = await mailboxes.credentials(userId, mailboxId);
    if (!creds) throw new AppError(404, 'not_found', 'Mailbox not found');
    return { provider: getProvider(creds.provider), address: creds.address, password: creds.password };
  }
  const tag = <T extends object>(mailboxId: ObjectId, m: T) => ({ mailboxId: mailboxId.toHexString(), ...m });
  const newestFirst = (a: MessageSummary, b: MessageSummary) => (b.date ?? '').localeCompare(a.date ?? '');

  const codeOf = (err: unknown) => (err instanceof AppError ? err.code : 'internal_error');

  const svc: MessageService = {
    async search(userId, { mailboxId, folder, criteria, limit }) {
      const opts = { folder, criteria, limit };
      if (mailboxId) {
        const found = await reader.search(await accessFor(userId, mailboxId), opts);
        return { ...found, items: found.items.map((m) => tag(mailboxId, m)), errors: [] };
      }
      const items: MessageWithMailbox[] = [];
      const errors: SearchResponse['errors'] = [];
      let total = 0;
      let truncated = false;
      await Promise.all(
        (await mailboxes.list(userId)).map(async (box) => {
          try {
            const id = toObjectId(box.id);
            const found = await reader.search(await accessFor(userId, id), opts);
            items.push(...found.items.map((m) => tag(id, m)));
            total += found.total;
            truncated ||= found.truncated;
          } catch (err) {
            errors.push({ mailboxId: box.id, error: codeOf(err) });
          }
        }),
      );
      return { items: items.sort(newestFirst).slice(0, limit), total, truncated, errors };
    },

    async getMany(userId, refs) {
      const results: Array<FullMessageWithMailbox | string> = refs.map(() => 'internal_error');
      // One login per mailbox.
      await Promise.all(
        [...new Set(refs.map((r) => r.mailboxId))].map(async (mailboxId) => {
          const mine = [...refs.entries()].filter(([, r]) => r.mailboxId === mailboxId);
          let outcomes: ReadOutcome[] | string;
          try {
            const access = await accessFor(userId, toObjectId(mailboxId));
            outcomes = await reader.getMany(access, mine.map(([, r]) => ({ folder: r.folder, uid: r.uid })));
          } catch (err) {
            outcomes = codeOf(err);
          }
          mine.forEach(([i], n) => {
            const outcome = typeof outcomes === 'string' ? outcomes : (outcomes[n] ?? 'not_found');
            results[i] = typeof outcome === 'string' ? outcome : tag(toObjectId(mailboxId), outcome);
          });
        }),
      );
      return {
        items: results.filter((r): r is FullMessageWithMailbox => typeof r !== 'string'),
        errors: refs.flatMap((ref, i) => {
          const result = results[i];
          return typeof result === 'string' ? [{ ...ref, error: result }] : [];
        }),
      };
    },

    async organize(userId, refs, action) {
      // A mailbox that isn't the caller's answers 404 before anything anywhere is changed.
      const access = new Map<string, MailAccess>();
      for (const mailboxId of new Set(refs.map((r) => r.mailboxId))) {
        access.set(mailboxId, await accessFor(userId, toObjectId(mailboxId)));
      }
      const results: Array<OrganizeOutcome | string> = refs.map(() => 'internal_error');
      await Promise.all(
        [...access].map(async ([mailboxId, box]) => {
          const mine = [...refs.entries()].filter(([, r]) => r.mailboxId === mailboxId);
          try {
            const outcomes = await organizer.apply(box, mine.map(([, r]) => ({ folder: r.folder, uid: r.uid })), action);
            mine.forEach(([i], n) => (results[i] = outcomes[n] ?? 'not_found'));
          } catch (err) {
            // One mailbox asked for: the caller gets its real answer, e.g. "no Archive folder".
            if (access.size === 1) throw err;
            mine.forEach(([i]) => (results[i] = codeOf(err)));
          }
        }),
      );
      const response: OrganizeResponse = { items: [], errors: [] };
      refs.forEach((ref, i) => {
        const result = results[i]!;
        if (typeof result === 'string') response.errors.push({ ...ref, error: result });
        else response.items.push({ ...ref, newFolder: result.folder, newUid: result.uid });
      });
      return response;
    },

    async folders(userId, mailboxId) {
      return reader.folders(await accessFor(userId, mailboxId));
    },

    async listAll(userId, { limit, unread }) {
      const boxes = await mailboxes.list(userId);
      const items: MessageWithMailbox[] = [];
      const errors: Array<{ mailboxId: string; error: string }> = [];
      await Promise.all(
        boxes.map(async (box) => {
          try {
            const id = toObjectId(box.id);
            const access = await accessFor(userId, id);
            for (const m of await reader.list(access, { folder: 'INBOX', limit, unread })) items.push(tag(id, m));
          } catch (err) {
            errors.push({ mailboxId: box.id, error: err instanceof AppError ? err.code : 'internal_error' });
          }
        }),
      );
      return { items: items.sort(newestFirst).slice(0, limit), errors };
    },

    async list(userId, mailboxId, opts) {
      const access = await accessFor(userId, mailboxId);
      return (await reader.list(access, opts)).map((m) => tag(mailboxId, m));
    },

    async get(userId, mailboxId, opts) {
      const access = await accessFor(userId, mailboxId);
      const msg = await reader.get(access, opts);
      if (!msg) throw new AppError(404, 'not_found', 'Message not found');
      return tag(mailboxId, msg);
    },

    async file(userId, mailboxId, { folder, uid, index }) {
      const access = await accessFor(userId, mailboxId);
      const found = (await reader.files(access, { folder, uid }, index))?.[0];
      if (!found) throw new AppError(404, 'not_found', 'Attachment not found');
      if (!found.data) throw new AppError(413, 'attachment_too_large', 'This attachment is over 10 MB: open it in webmail');
      return { filename: safeName(found.filename), contentType: safeType(found.contentType), data: found.data };
    },

    async latest(userId, mailboxId) {
      const [newest] = await svc.list(userId, mailboxId, { folder: 'INBOX', limit: 1, unread: false });
      if (!newest) throw new AppError(404, 'not_found', 'This mailbox has no messages');
      return svc.get(userId, mailboxId, { folder: 'INBOX', uid: newest.uid, markSeen: false });
    },
  };
  return svc;
}
