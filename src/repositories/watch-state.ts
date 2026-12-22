import type { Db, ObjectId } from 'mongodb';
import { collections, type FolderCursor, type WatchStateDoc } from '../db/collections.js';

/**
 * Where the watcher got to in each folder — SPEC §6.4. A cursor is moved forward with `advance`, and
 * back with `rewind`; `rev` makes a scan that was running during a rewind lose its write.
 */

const key = (userId: ObjectId, mailboxId: ObjectId, folder: string) => ({ userId, mailboxId, folder });

async function mailboxExists(db: Db, userId: ObjectId, mailboxId: ObjectId): Promise<boolean> {
  return (await collections(db).mailboxes.countDocuments({ _id: mailboxId, userId }, { limit: 1 })) > 0;
}

export function listCursors(db: Db, userId: ObjectId, mailboxId: ObjectId): Promise<WatchStateDoc[]> {
  return collections(db).watchState.find({ userId, mailboxId }).toArray();
}

/**
 * Makes sure the folders are (re)read from these positions at the latest: a missing cursor is
 * created there, one that is further on is moved back. Cursors never move forward here.
 * Uids of different UIDVALIDITYs can't be compared: the cursor then gets one that matches nothing,
 * so the next scan reads by date, from the earlier of the two.
 */
export async function rewind(db: Db, userId: ObjectId, mailboxId: ObjectId, cursors: FolderCursor[]): Promise<void> {
  const c = collections(db);
  for (const { folder, uidValidity, lastUid, scannedAt } of cursors) {
    await c.watchState.updateOne(
      key(userId, mailboxId, folder),
      [
        {
          $set: {
            uidValidity: { $cond: [{ $eq: [{ $ifNull: ['$uidValidity', uidValidity] }, uidValidity] }, uidValidity, ''] },
            // $min skips a missing field, so a new cursor takes the given values.
            lastUid: { $min: ['$lastUid', lastUid] },
            scannedAt: { $min: ['$scannedAt', scannedAt] },
            rev: { $add: [{ $ifNull: ['$rev', 0] }, 1] },
          },
        },
      ],
      { upsert: true },
    );
  }
  // Checked after writing: deleteMailbox removes the mailbox document before its cursors.
  if (!(await mailboxExists(db, userId, mailboxId))) await c.watchState.deleteMany({ userId, mailboxId });
}

/** The cursor of a folder, created from `start` if it has none. null = the mailbox is gone. */
export async function openCursor(db: Db, userId: ObjectId, mailboxId: ObjectId, start: FolderCursor): Promise<WatchStateDoc | null> {
  const c = collections(db);
  const { folder, uidValidity, lastUid, scannedAt } = start;
  const doc = await c.watchState.findOneAndUpdate(
    key(userId, mailboxId, folder),
    { $setOnInsert: { uidValidity, lastUid, scannedAt, rev: 0 } },
    { upsert: true, returnDocument: 'after' },
  );
  if (await mailboxExists(db, userId, mailboxId)) return doc;
  await c.watchState.deleteMany({ userId, mailboxId });
  return null;
}

/** false = the cursor was rewound or removed since it was read: nothing was written. */
export async function advance(
  db: Db,
  cursor: WatchStateDoc,
  set: { lastUid: number; uidValidity: string; scannedAt: Date },
): Promise<boolean> {
  const res = await collections(db).watchState.updateOne({ _id: cursor._id, userId: cursor.userId, rev: cursor.rev }, { $set: set });
  return res.matchedCount > 0;
}
