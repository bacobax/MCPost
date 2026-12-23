import type { ImapFlow } from 'imapflow';
import { AppError } from '../lib/errors.js';
import { inFolder, search } from './imap.js';
import type { MailAccess, MessageRef } from './mail-reader.js';
import { withImap } from './mail-writer.js';

/**
 * Organising mail over IMAP (SPEC §4.3): read/unread, archive, move, trash. Nothing is ever deleted
 * for good: "trash" moves to the provider's Trash, and no EXPUNGE is sent that could reach a message
 * other than the ones named.
 */

export type OrganizeAction =
  | { type: 'mark_read' }
  | { type: 'mark_unread' }
  | { type: 'archive' }
  | { type: 'trash' }
  | { type: 'move'; to: string };

/** Where the message is now. `uid` is null when the server does not say what it became. */
export type OrganizeOutcome = { folder: string; uid: number | null } | 'not_found' | 'folder_not_found' | 'refused';

export interface MailOrganizer {
  /** One login; outcomes in the order of `refs`. */
  apply(access: MailAccess, refs: MessageRef[], action: OrganizeAction): Promise<OrganizeOutcome[]>;
}

/**
 * Without MOVE, imapflow copies, flags \Deleted and expunges. Without UIDPLUS that expunge removes
 * EVERY message flagged \Deleted in the folder, so such a server is refused.
 */
function requireSafeMove(client: ImapFlow): void {
  if (client.capabilities.has('MOVE') || client.capabilities.has('UIDPLUS')) return;
  throw new AppError(422, 'move_not_supported', 'This mail server cannot move messages safely: do it in webmail');
}

async function folderByUse(client: ImapFlow, use: '\\Archive' | '\\Trash' | '\\All'): Promise<string> {
  const found = (await client.list()).find((f) => f.specialUse === use)?.path;
  if (!found) {
    const name = use.slice(1);
    throw new AppError(422, 'folder_not_found', `This mailbox has no ${name} folder (IMAP SPECIAL-USE): move to a folder by name instead`);
  }
  return found;
}

const isMissingFolder = (err: unknown) => {
  const e = err as { serverResponseCode?: unknown; mailboxMissing?: boolean } | null;
  return Boolean(e?.mailboxMissing) || e?.serverResponseCode === 'NONEXISTENT';
};

/** Runs `fn` with the folder opened for changes. */
async function changing<T>(client: ImapFlow, folder: string, fn: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(folder);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/** Moves uids of the open folder. null = refused; else what each became. */
async function move(client: ImapFlow, uids: number[], to: string): Promise<Map<number, number> | null> {
  requireSafeMove(client);
  const result = await client.messageMove(uids.join(','), to, { uid: true });
  return result ? (result.uidMap ?? new Map()) : null;
}

/**
 * Gmail's archive is taking the message out of INBOX, wherever it was named from: a search finds mail
 * in All Mail, where "moving it to All Mail" would do nothing.
 */
async function archiveOnGmail(client: ImapFlow, folder: string, uids: number[]): Promise<Map<number, OrganizeOutcome>> {
  const allMail = await folderByUse(client, '\\All');
  const out = new Map<number, OrganizeOutcome>();

  if (folder.toUpperCase() === 'INBOX') {
    const moved = await changing(client, folder, () => move(client, uids, allMail));
    for (const uid of uids) out.set(uid, moved ? { folder: allMail, uid: moved.get(uid) ?? null } : 'refused');
    return out;
  }

  const ids = new Map<number, string>();
  await inFolder(client, folder, async () => {
    for await (const msg of client.fetch(uids.join(','), { uid: true }, { uid: true })) {
      if (msg.emailId) ids.set(msg.uid, msg.emailId);
    }
  });
  await changing(client, 'INBOX', async () => {
    for (const uid of uids) {
      const emailId = ids.get(uid);
      if (!emailId) {
        out.set(uid, 'refused');
        continue;
      }
      const inInbox = await search(client, { emailId });
      // Not in INBOX: already archived. Either way the message stays where it was named.
      const done = inInbox.length === 0 || (await move(client, inInbox, allMail)) !== null;
      out.set(uid, done ? { folder, uid } : 'refused');
    }
  });
  return out;
}

export const imapMailOrganizer: MailOrganizer = {
  apply: (access, refs, action) =>
    withImap(access, async (client) => {
      const out: OrganizeOutcome[] = refs.map(() => 'not_found');

      // The destination is settled before anything is touched.
      let target: string | null = null;
      const gmailArchive = action.type === 'archive' && access.provider.nativeThreads;
      if (action.type === 'trash') target = await folderByUse(client, '\\Trash');
      else if (action.type === 'archive' && !gmailArchive) target = await folderByUse(client, '\\Archive');
      else if (action.type === 'move') {
        const found = (await client.list()).find((f) => f.path === action.to && !f.flags?.has('\\Noselect'));
        if (!found) throw new AppError(404, 'folder_not_found', 'The destination folder does not exist in this mailbox');
        target = found.path;
      }

      for (const folder of new Set(refs.map((r) => r.folder))) {
        const mine = [...refs.entries()].filter(([, r]) => r.folder === folder);
        const set = (uid: number, outcome: OrganizeOutcome) => {
          for (const [i, r] of mine) if (r.uid === uid) out[i] = outcome;
        };
        try {
          const uids = await inFolder(client, folder, () => search(client, { uid: mine.map(([, r]) => r.uid).join(',') }));
          const present = [...new Set(mine.map(([, r]) => r.uid))].filter((uid) => uids.includes(uid));
          if (present.length === 0) continue;

          if (action.type === 'mark_read' || action.type === 'mark_unread') {
            const ok = await changing(client, folder, () =>
              action.type === 'mark_read'
                ? client.messageFlagsAdd(present.join(','), ['\\Seen'], { uid: true })
                : client.messageFlagsRemove(present.join(','), ['\\Seen'], { uid: true }),
            );
            for (const uid of present) set(uid, ok ? { folder, uid } : 'refused');
          } else if (gmailArchive) {
            for (const [uid, outcome] of await archiveOnGmail(client, folder, present)) set(uid, outcome);
          } else if (target === folder) {
            for (const uid of present) set(uid, { folder, uid });
          } else {
            const moved = await changing(client, folder, () => move(client, present, target!));
            for (const uid of present) set(uid, moved ? { folder: target!, uid: moved.get(uid) ?? null } : 'refused');
          }
        } catch (err) {
          if (!isMissingFolder(err)) throw err;
          for (const [i] of mine) out[i] = 'folder_not_found';
        }
      }
      return out;
    }),
};
