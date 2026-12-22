import { ObjectId, type Db } from 'mongodb';
import { listApiTokens, type ApiTokenView } from '../repositories/api-tokens.js';
import { countUserContent, deleteUserData, findUser, setUserDisabled, type UserView } from '../repositories/users.js';
import type { MailboxView } from '../repositories/mailboxes.js';
import type { MailboxService } from './mailboxes.js';
import type { Watcher } from './watcher.js';

/** What the admin can see about one user, and deleting them for good — SPEC §1.2, §1.5. */

export interface UserDetail extends UserView {
  mailboxes: Array<MailboxView & { watching: boolean }>;
  apiTokens: ApiTokenView[];
  counts: { drafts: number; threads: number };
}

/** Addresses, token metadata and counts only: no credential, token value, hash or mail. */
export async function userDetail(db: Db, mailboxes: MailboxService, watcher: Watcher, id: ObjectId): Promise<UserDetail | null> {
  const user = await findUser(db, id);
  if (!user) return null;
  const [boxes, apiTokens, counts] = await Promise.all([mailboxes.list(id), listApiTokens(db, id), countUserContent(db, id)]);
  return { ...user, mailboxes: boxes.map((m) => ({ ...m, watching: watcher.isWatching(m.id) })), apiTokens, counts };
}

/**
 * Deletes a user and everything stored for them. Nothing changes at the mail providers.
 * No transactions, so the order matters:
 * 1. disable, so their sessions and tokens stop working at once;
 * 2. remove the mailboxes one by one, stopping each watcher (afterwards they can't be listed any more);
 * 3. sweep what is left, and the user last.
 * A mailbox being registered meanwhile is removed by the registration itself (services/mailboxes.ts).
 */
export async function deleteUser(db: Db, mailboxes: MailboxService, watcher: Watcher, id: ObjectId): Promise<boolean> {
  if (!(await setUserDisabled(db, id, true))) return false;
  for (const box of await mailboxes.list(id)) {
    const mailboxId = new ObjectId(box.id);
    await mailboxes.remove(id, mailboxId);
    await watcher.sync(id, mailboxId);
  }
  await deleteUserData(db, id);
  return true;
}
