import { Readable } from 'node:stream';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { AppError } from '../lib/errors.js';
import type { ProviderCopy } from '../db/collections.js';
import type { MailAccess } from './mail-reader.js';

/**
 * Writes to the provider (SPEC §5): drafts to the \Drafts folder over IMAP, and sending over SMTP.
 * Like the reader and the login test, errors become fixed AppErrors: the provider's own wording
 * never reaches a response or a log.
 */

export interface MailWriter {
  /** IMAP APPEND with \Draft to the special-use \Drafts folder; removes `replace` afterwards. */
  saveDraft(access: MailAccess, raw: Buffer, replace: ProviderCopy | null): Promise<ProviderCopy>;
  /** Removes the provider copy. Resolves false if it was already gone. */
  removeDraft(access: MailAccess, copy: ProviderCopy): Promise<boolean>;
  /**
   * SMTP. `envelopeTo` includes Bcc recipients; `raw` has no Bcc header. Fails with `send_unconfirmed`
   * when no answer came back and the message may be out; with any other error it was not sent.
   */
  send(access: MailAccess, message: { raw: Buffer; envelopeTo: string[] }): Promise<void>;
  /** Appends to the special-use \Sent folder, flagged \Seen. */
  saveSent(access: MailAccess, raw: Buffer): Promise<void>;
}

export function mapImapError(err: unknown): AppError {
  const e = err as { authenticationFailed?: boolean; code?: unknown } | null;
  if (e?.authenticationFailed) {
    return new AppError(422, 'mailbox_login_failed', 'The provider refused the stored login: register the mailbox again', { protocol: 'imap' });
  }
  const reason = typeof e?.code === 'string' && /^[A-Za-z_]{2,40}$/.test(e.code) ? e.code : undefined;
  return new AppError(502, 'mail_server_unreachable', 'Could not reach the IMAP server', { protocol: 'imap', ...(reason ? { reason } : {}) });
}

export async function withImap<T>(access: MailAccess, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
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
    throw err instanceof AppError ? err : mapImapError(err);
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

/** By SPECIAL-USE, never a name of ours; where the server flags none, imapflow knows the usual names (SPEC §2). */
export async function findSpecialFolder(client: ImapFlow, use: '\\Drafts' | '\\Sent' | '\\All'): Promise<string | null> {
  return (await client.list()).find((m) => m.specialUse === use)?.path ?? null;
}

async function specialFolder(client: ImapFlow, use: '\\Drafts' | '\\Sent'): Promise<string> {
  const found = await findSpecialFolder(client, use);
  if (!found) {
    throw new AppError(422, 'folder_not_found', `This mailbox has no ${use.slice(1)} folder (IMAP SPECIAL-USE)`);
  }
  return found;
}

async function deleteCopy(client: ImapFlow, copy: ProviderCopy): Promise<boolean> {
  const lock = await client.getMailboxLock(copy.folder);
  try {
    // A different UIDVALIDITY means the folder was rebuilt: the stored uid is meaningless, delete nothing.
    if (String(client.mailbox && client.mailbox.uidValidity) !== copy.uidValidity) return false;
    return await client.messageDelete(String(copy.uid), { uid: true });
  } finally {
    lock.release();
  }
}

export const imapMailWriter: MailWriter = {
  saveDraft: (access, raw, replace) =>
    withImap(access, async (client) => {
      const folder = await specialFolder(client, '\\Drafts');
      const res = await client.append(folder, raw, ['\\Draft', '\\Seen']);
      if (!res || !res.uid || res.uidValidity === undefined) {
        throw new AppError(502, 'mail_server_unreachable', 'The provider did not confirm the saved draft', { protocol: 'imap' });
      }
      const created: ProviderCopy = { folder: res.destination, uid: res.uid, uidValidity: String(res.uidValidity) };
      if (replace) {
        try {
          await deleteCopy(client, replace);
        } catch {
          // The new copy is saved; a leftover old one is harmless and the user can remove it in webmail.
        }
      }
      return created;
    }),

  removeDraft: (access, copy) => withImap(access, (client) => deleteCopy(client, copy)),

  async send(access, { raw, envelopeTo }) {
    const transport = nodemailer.createTransport({
      host: access.provider.smtp.host,
      port: access.provider.smtp.port,
      secure: access.provider.smtp.secure,
      requireTLS: access.provider.smtp.requireTLS === true,
      auth: { user: access.address, pass: access.password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      logger: false,
    });
    // nodemailer opens the message only once it is logged in, so if this was never read nothing can have left.
    let opened = false;
    const body = new Readable({
      read() {
        opened = true;
        this.push(raw);
        this.push(null);
      },
    });
    try {
      await transport.sendMail({ envelope: { from: access.address, to: envelopeTo }, raw: body });
    } catch (err) {
      const e = err as { code?: unknown; responseCode?: unknown } | null;
      if (e?.code === 'EAUTH') {
        throw new AppError(422, 'mailbox_login_failed', 'The provider refused the stored login: register the mailbox again', { protocol: 'smtp' });
      }
      // A rejected recipient or message is the provider's answer, not an outage.
      // ETLS is a failed STARTTLS: it carries a 5xx too, but nothing was offered for sending.
      if (e?.code === 'EENVELOPE' || (e?.code !== 'ETLS' && typeof e?.responseCode === 'number' && e.responseCode >= 500)) {
        throw new AppError(422, 'send_rejected', 'The provider refused to send this message (check the recipients)', { protocol: 'smtp' });
      }
      const reason = typeof e?.code === 'string' && /^[A-Za-z_]{2,40}$/.test(e.code) ? e.code : undefined;
      // A 4xx reply is an answer too. Without one, a lost connection or a timeout says nothing about the message.
      const answered = (typeof e?.responseCode === 'number' && e.responseCode >= 400) || e?.code === 'EMESSAGE' || e?.code === 'ETLS';
      if (opened && !answered) {
        throw new AppError(502, 'send_unconfirmed', 'The provider did not confirm this message, so it may have been sent: look in the Sent folder before sending it again', {
          protocol: 'smtp',
          ...(reason ? { reason } : {}),
        });
      }
      throw new AppError(502, 'mail_server_unreachable', 'Could not send through the SMTP server', { protocol: 'smtp', ...(reason ? { reason } : {}) });
    } finally {
      transport.close();
    }
  },

  saveSent: (access, raw) =>
    withImap(access, async (client) => {
      const folder = await specialFolder(client, '\\Sent');
      await client.append(folder, raw, ['\\Seen']);
    }),
};
