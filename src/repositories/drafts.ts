import type { Db, ObjectId } from 'mongodb';
import { collections, type DraftDoc, type DraftFileDoc, type ProviderCopy } from '../db/collections.js';

/**
 * Drafts — SPEC §5. Every query is filtered by `userId`: another user's draft is just not found.
 * These return documents; the service builds the API view (it needs to render the message).
 */

/**
 * Stores a new draft. 'mailbox_gone' = the mailbox was removed while the draft was being prepared.
 * Nothing is kept then, nor on an error.
 */
export async function insertDraft(db: Db, doc: DraftDoc): Promise<'stored' | 'mailbox_gone'> {
  const c = collections(db);
  const { _id, userId, mailboxId } = doc;
  const discard = () => c.drafts.deleteOne({ _id, userId });
  try {
    await c.drafts.insertOne(doc);
    // Checked AFTER the insert: deleteMailbox removes the mailbox document before its drafts, so a
    // removal is either seen here or comes later and takes this draft with it.
    if ((await c.mailboxes.countDocuments({ _id: mailboxId, userId }, { limit: 1 })) > 0) return 'stored';
    await discard();
    return 'mailbox_gone';
  } catch (err) {
    await discard().catch(() => {});
    throw err;
  }
}

export function findDraft(db: Db, userId: ObjectId, id: ObjectId): Promise<DraftDoc | null> {
  return collections(db).drafts.findOne({ _id: id, userId });
}

export function listDrafts(
  db: Db,
  userId: ObjectId,
  filter: { mailboxId?: ObjectId; status?: 'draft' | 'sent' },
): Promise<DraftDoc[]> {
  return collections(db)
    .drafts.find({
      userId,
      ...(filter.mailboxId ? { mailboxId: filter.mailboxId } : {}),
      // A draft being sent right now still counts as a draft.
      ...(filter.status === 'sent' ? { status: 'sent' as const } : filter.status === 'draft' ? { status: { $ne: 'sent' as const } } : {}),
    })
    .sort({ updatedAt: -1, _id: -1 })
    .limit(500)
    .toArray();
}

export type DraftContent = Pick<DraftDoc, 'to' | 'cc' | 'bcc' | 'subject' | 'text'>;
type StoredContent = DraftContent & Pick<DraftDoc, 'replyToDiffers' | 'attachments'>;

/** Matches a draft at this revision; drafts stored before revisions existed count as 0. */
const atRev = (rev: number) => (rev === 0 ? { $in: [0, null] as unknown as number[] } : rev);

/**
 * Edits a draft only while it is still a plain draft at the revision the edit was made from, and
 * withdraws any request to send it. false = it was sent, is being sent, or changed meanwhile.
 */
export async function updateDraftContent(
  db: Db,
  userId: ObjectId,
  id: ObjectId,
  content: StoredContent,
  providerCopy: ProviderCopy | null,
  rev: number,
  now: Date,
): Promise<boolean> {
  const res = await collections(db).drafts.updateOne(
    { _id: id, userId, status: 'draft', rev: atRev(rev) },
    { $set: { ...content, providerCopy, updatedAt: now, sendRequestedAt: null, rev: rev + 1 } },
  );
  return res.matchedCount > 0;
}

/** Marks a draft as waiting for the user to send it (or not any more). null = not a plain draft. */
export function setSendRequest(db: Db, userId: ObjectId, id: ObjectId, at: Date | null): Promise<DraftDoc | null> {
  return collections(db).drafts.findOneAndUpdate(
    { _id: id, userId, status: 'draft' },
    { $set: { sendRequestedAt: at } },
    { returnDocument: 'after' },
  );
}

/** Deletes unless a send is in progress. */
export async function deleteDraft(db: Db, userId: ObjectId, id: ObjectId): Promise<boolean> {
  const res = await collections(db).drafts.deleteOne({ _id: id, userId, status: { $ne: 'sending' } });
  return res.deletedCount > 0;
}

export const STALE_SEND_MS = 5 * 60_000;

/**
 * Gives back a draft whose send was abandoned (claimed more than five minutes ago): the server stopped
 * in the middle, so the message may be out. The mark stays, whatever the next attempt answers.
 */
export async function releaseAbandonedSend(db: Db, userId: ObjectId, id: ObjectId, now: Date): Promise<void> {
  await collections(db).drafts.updateOne(
    { _id: id, userId, status: 'sending', sendingAt: { $lt: new Date(now.getTime() - STALE_SEND_MS) } },
    { $set: { status: 'draft', sendingAt: null, sendUncertainAt: now } },
  );
}

/**
 * Takes the send claim in one atomic write, so two requests can't both send. `rev` is the revision the
 * user read: a draft changed since isn't claimed.
 */
export function claimDraftForSend(db: Db, userId: ObjectId, id: ObjectId, rev: number, now: Date): Promise<DraftDoc | null> {
  return collections(db).drafts.findOneAndUpdate(
    { _id: id, userId, rev: atRev(rev), status: 'draft' },
    { $set: { status: 'sending', sendingAt: now } },
    { returnDocument: 'after' },
  );
}

/**
 * The claim for a token. Stricter: an abandoned send, or one that was never confirmed, may have gone
 * out, and only a person can look before sending it again.
 */
export function claimDraftForTokenSend(db: Db, userId: ObjectId, id: ObjectId, rev: number, now: Date): Promise<DraftDoc | null> {
  return collections(db).drafts.findOneAndUpdate(
    { _id: id, userId, rev: atRev(rev), status: 'draft', sendUncertainAt: null },
    { $set: { status: 'sending', sendingAt: now } },
    { returnDocument: 'after' },
  );
}

/** Gives a draft back after a send that failed. `uncertainAt` = the message may have gone out all the same. */
export async function releaseSendClaim(db: Db, userId: ObjectId, id: ObjectId, uncertainAt: Date | null): Promise<void> {
  await collections(db).drafts.updateOne(
    { _id: id, userId, status: 'sending' },
    { $set: { status: 'draft', sendingAt: null, ...(uncertainAt ? { sendUncertainAt: uncertainAt } : {}) } },
  );
}

export async function markDraftSent(db: Db, userId: ObjectId, id: ObjectId, now: Date): Promise<void> {
  await collections(db).drafts.updateOne(
    { _id: id, userId },
    { $set: { status: 'sent', sendingAt: null, sentAt: now, providerCopy: null, sendRequestedAt: null, sendUncertainAt: null, updatedAt: now } },
  );
}

export async function insertDraftFiles(db: Db, files: DraftFileDoc[]): Promise<void> {
  if (files.length > 0) await collections(db).draftFiles.insertMany(files);
}

export function findDraftFiles(db: Db, userId: ObjectId, draftId: ObjectId, ids: ObjectId[]): Promise<DraftFileDoc[]> {
  return collections(db).draftFiles.find({ userId, draftId, _id: { $in: ids } }).toArray();
}

/** Without `ids`, every file of the draft. */
export async function deleteDraftFiles(db: Db, userId: ObjectId, draftId: ObjectId, ids?: ObjectId[]): Promise<void> {
  await collections(db).draftFiles.deleteMany({ userId, draftId, ...(ids ? { _id: { $in: ids } } : {}) });
}
