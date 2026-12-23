import type { ImapFlow } from 'imapflow';
import { AppError } from '../lib/errors.js';

/** Small IMAP helpers shared by the services that read mail. */

/** Runs `fn` with the folder opened read-only. */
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
