import type { Collection, Db, ObjectId } from 'mongodb';
import { collections, type UserDoc } from '../db/collections.js';

/** Users — SPEC §1.2, §1.3. */

export interface UserView {
  id: string;
  username: string;
  disabled: boolean;
  createdAt: string;
}

/** Never read password hashes into memory for listing. */
const VIEW_PROJECTION = { username: 1, disabled: 1, createdAt: 1 } as const;

function toView(doc: Pick<UserDoc, '_id' | 'username' | 'disabled' | 'createdAt'>): UserView {
  return {
    id: doc._id.toHexString(),
    username: doc.username,
    disabled: doc.disabled,
    createdAt: doc.createdAt.toISOString(),
  };
}

/** All users, oldest first. */
export async function listUsers(db: Db): Promise<UserView[]> {
  const docs = await collections(db)
    .users.find({}, { projection: VIEW_PROJECTION, sort: { createdAt: 1 } })
    .toArray();
  return docs.map(toView);
}

/**
 * Disables or enables a user. Disabling also revokes every session and API token the user has,
 * so existing credentials stop working at once. Re-enabling does not bring them back.
 * Returns null if the user doesn't exist.
 */
export async function setUserDisabled(db: Db, id: ObjectId, disabled: boolean): Promise<UserView | null> {
  const c = collections(db);
  const doc = await c.users.findOneAndUpdate(
    { _id: id },
    { $set: { disabled } },
    { projection: VIEW_PROJECTION, returnDocument: 'after' },
  );
  if (!doc) return null;

  if (disabled) {
    const now = new Date();
    await Promise.all([
      c.sessions.updateMany({ userId: id, revokedAt: null }, { $set: { revokedAt: now } }),
      c.apiTokens.updateMany({ userId: id, revokedAt: null }, { $set: { revokedAt: now } }),
    ]);
    // Their mailbox watchers are stopped by the route (src/services/watcher.ts).
  }
  return toView(doc);
}

/** Inserts a new user. Throws a MongoServerError with code 11000 if the username is taken. */
export async function insertUser(db: Db, doc: UserDoc): Promise<UserView> {
  await collections(db).users.insertOne(doc);
  return toView(doc);
}

/** For login only: the one place that reads a password hash. */
export async function findUserForLogin(
  db: Db,
  username: string,
): Promise<Pick<UserDoc, '_id' | 'username' | 'passwordHash' | 'disabled'> | null> {
  return collections(db).users.findOne(
    { username },
    { projection: { username: 1, passwordHash: 1, disabled: 1 } },
  );
}

/** The user behind a session, if they exist and are enabled (SPEC §1.3). No secrets are read. */
export async function findActiveUser(
  db: Db,
  id: ObjectId,
): Promise<Pick<UserDoc, '_id' | 'username' | 'createdAt'> | null> {
  return collections(db).users.findOne(
    { _id: id, disabled: false },
    { projection: { username: 1, createdAt: 1 } },
  );
}

/** For password change only: the stored hash, or null if the user doesn't exist. */
export async function findPasswordHash(db: Db, id: ObjectId): Promise<string | null> {
  const doc = await collections(db).users.findOne({ _id: id }, { projection: { passwordHash: 1 } });
  return doc?.passwordHash ?? null;
}

export async function setPasswordHash(db: Db, id: ObjectId, passwordHash: string): Promise<void> {
  await collections(db).users.updateOne({ _id: id }, { $set: { passwordHash } });
}

/** Whether a user exists and is enabled. */
export async function isUserActive(db: Db, id: ObjectId): Promise<boolean> {
  const doc = await collections(db).users.findOne({ _id: id }, { projection: { disabled: 1 } });
  return doc !== null && !doc.disabled;
}

/** One user's basic information, or null. No password hash is read. */
export async function findUser(db: Db, id: ObjectId): Promise<UserView | null> {
  const doc = await collections(db).users.findOne({ _id: id }, { projection: VIEW_PROJECTION });
  return doc ? toView(doc) : null;
}

export async function countUserContent(db: Db, userId: ObjectId): Promise<{ drafts: number; threads: number }> {
  const c = collections(db);
  const [drafts, threads] = await Promise.all([c.drafts.countDocuments({ userId }), c.threads.countDocuments({ userId })]);
  return { drafts, threads };
}

/** Everything stored under the user, then the user. The user goes last, so a failed delete can be run again. */
export async function deleteUserData(db: Db, userId: ObjectId): Promise<void> {
  const c = collections(db);
  await Promise.all(
    [c.sessions, c.apiTokens, c.oauthCodes, c.oauthRefreshTokens, c.mailboxes, c.drafts, c.draftFiles, c.uploadGrants, c.contacts, c.recipients, c.sendCounts, c.sendLog, c.threads, c.threadMessages, c.watchState].map((collection) =>
      (collection as unknown as Collection<{ userId: ObjectId }>).deleteMany({ userId }),
    ),
  );
  await c.users.deleteOne({ _id: userId });
}
