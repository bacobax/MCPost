import type { ObjectId } from 'mongodb';
import { toObjectId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { getProvider } from '../providers/index.js';
import type { MailboxService } from './mailboxes.js';
import type { MailAccess, MailReader, MessageFull, MessageSummary } from './mail-reader.js';

/** Reading mail — SPEC §4. Looks up the caller's mailbox (404 if not theirs) and asks the reader. */

export type MessageWithMailbox = MessageSummary & { mailboxId: string };
export type FullMessageWithMailbox = MessageFull & { mailboxId: string };

export interface MessageService {
  listAll(userId: ObjectId, opts: { limit: number; unread: boolean }): Promise<{
    items: MessageWithMailbox[];
    errors: Array<{ mailboxId: string; error: string }>;
  }>;
  list(userId: ObjectId, mailboxId: ObjectId, opts: { folder: string; limit: number; unread: boolean }): Promise<MessageWithMailbox[]>;
  get(userId: ObjectId, mailboxId: ObjectId, opts: { folder: string; uid: number; markSeen: boolean }): Promise<FullMessageWithMailbox>;
  /** The newest message of INBOX in full; 404 if it is empty. */
  latest(userId: ObjectId, mailboxId: ObjectId): Promise<FullMessageWithMailbox>;
}

export function createMessageService(mailboxes: MailboxService, reader: MailReader): MessageService {
  async function accessFor(userId: ObjectId, mailboxId: ObjectId): Promise<MailAccess> {
    const creds = await mailboxes.credentials(userId, mailboxId);
    if (!creds) throw new AppError(404, 'not_found', 'Mailbox not found');
    return { provider: getProvider(creds.provider), address: creds.address, password: creds.password };
  }
  const tag = <T extends object>(mailboxId: ObjectId, m: T) => ({ mailboxId: mailboxId.toHexString(), ...m });
  const newestFirst = (a: MessageSummary, b: MessageSummary) => (b.date ?? '').localeCompare(a.date ?? '');

  const svc: MessageService = {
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

    async latest(userId, mailboxId) {
      const [newest] = await svc.list(userId, mailboxId, { folder: 'INBOX', limit: 1, unread: false });
      if (!newest) throw new AppError(404, 'not_found', 'This mailbox has no messages');
      return svc.get(userId, mailboxId, { folder: 'INBOX', uid: newest.uid, markSeen: false });
    },
  };
  return svc;
}
