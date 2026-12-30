import type { Binary, Collection, Db, ObjectId } from 'mongodb';
import type { Scope, SendTo } from '../auth/scopes.js';
import type { ProviderId } from '../providers/index.js';

/*
 * MongoDB collections and their document shapes — SPEC §10.
 * Only repositories (src/repositories/) touch these directly.
 * Dates are stored as BSON dates; the repositories turn them into ISO strings for the API.
 */

export interface InviteDoc {
  _id: ObjectId;
  /** SHA-256 hex of the invite code. The code itself is never stored. */
  codeHash: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  usedBy: ObjectId | null;
  revokedAt: Date | null;
}

export interface UserDoc {
  _id: ObjectId;
  /** Lowercase, unique. */
  username: string;
  /** argon2id hash (step 2). Never returned by the API. */
  passwordHash: string;
  disabled: boolean;
  createdAt: Date;
}

/**
 * One document per refresh token (SPEC §1.3). A login starts a token family (`familyId`);
 * each refresh marks the presented token `rotatedAt` and adds the next token to the same family.
 * Presenting a token that was already rotated is treated as theft: every session of the user is revoked.
 */
export interface SessionDoc {
  _id: ObjectId;
  userId: ObjectId;
  familyId: ObjectId;
  /** SHA-256 hex of the refresh token. The token itself is never stored. */
  refreshHash: string;
  createdAt: Date;
  expiresAt: Date;
  /** Set when this token was exchanged for the next one. */
  rotatedAt: Date | null;
  /** Set by logout, password change, reuse detection, or the admin disabling the user. */
  revokedAt: Date | null;
}

/** User API tokens (SPEC §1.4). The `mcp_…` value itself is never stored. */
export interface ApiTokenDoc {
  _id: ObjectId;
  userId: ObjectId;
  name: string;
  /** SHA-256 hex of the token value. */
  tokenHash: string;
  /** First characters of the token (`mcp_Ab3x`), so the user can tell tokens apart in a list. */
  prefix: string;
  scopes: Scope[];
  /** Who it may send to (SPEC §5.5). Missing = 'none'. */
  sendTo?: SendTo;
  createdAt: Date;
  /** null = never expires. */
  expiresAt: Date | null;
  /** Set by requireApiToken (step 4). */
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /** Set for an app connected with OAuth (SPEC §1.8): `tokenHash` is then its current access token. */
  oauth?: {
    clientId: string;
    /** The host of `clientId`, shown to the user. */
    host: string;
    /** The access token stops then; the connection itself lasts until `expiresAt` or `revokedAt`. */
    accessExpiresAt: Date;
  };
}

/** An approval waiting to be exchanged by the app, once, within a minute (SPEC §1.8). */
export interface OAuthCodeDoc {
  _id: ObjectId;
  /** SHA-256 hex of the code. */
  codeHash: string;
  userId: ObjectId;
  /** The id the connection (an ApiTokenDoc) will get, so that using the code twice can end it. */
  grantId: ObjectId;
  clientId: string;
  clientHost: string;
  name: string;
  redirectUri: string;
  /** PKCE, S256. */
  codeChallenge: string;
  scopes: Scope[];
  sendTo: SendTo;
  grantExpiresAt: Date | null;
  expiresAt: Date;
  usedAt: Date | null;
  /** Someone presented it again. */
  replayed: boolean;
}

/** One document per refresh token of a connected app. Used ones stay until they expire, to notice a second use. */
export interface OAuthRefreshTokenDoc {
  _id: ObjectId;
  tokenHash: string;
  userId: ObjectId;
  grantId: ObjectId;
  clientId: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
}

/** A registered mailbox (SPEC §3). The app password is stored only encrypted. */
export interface MailboxDoc {
  _id: ObjectId;
  userId: ObjectId;
  provider: ProviderId;
  /** Trimmed and lowercased. Unique per user. */
  address: string;
  /** AES-256-GCM, `v1.<iv>.<tag>.<ciphertext>` (src/lib/crypto.ts). Never returned by the API. */
  credEnc: string;
  label: string | null;
  createdAt: Date;
}

/** Where the provider's copy of a draft lives (IMAP APPEND to \Drafts). */
export interface ProviderCopy {
  folder: string;
  uid: number;
  uidValidity: string;
}

/** A file attached to a draft. Its bytes are in `draftFiles`, copied there when it was attached. */
export interface DraftAttachment {
  id: ObjectId;
  filename: string;
  contentType: string;
  size: number;
}

/** The bytes of one attachment: apart from the draft, so lists don't load them. */
export interface DraftFileDoc {
  _id: ObjectId;
  userId: ObjectId;
  mailboxId: ObjectId;
  draftId: ObjectId;
  data: Binary;
}

/** A one-time link to put one file on one draft (SPEC §5.3). Gone once used, or after `expiresAt`. */
export interface UploadGrantDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** The API token that asked for it: revoking or rotating that token ends the link. */
  tokenId: ObjectId;
  draftId: ObjectId;
  filename: string;
  contentType: string;
  secretHash: string;
  createdAt: Date;
  expiresAt: Date;
}

/** A draft (SPEC §5). Always stored here; the provider copy is optional. */
export interface DraftDoc {
  _id: ObjectId;
  userId: ObjectId;
  mailboxId: ObjectId;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  /** Generated when the draft is created, so the same Message-ID is on the provider copy and on what is sent. */
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  providerCopy: ProviderCopy | null;
  /** 'sending' is the claim held while SMTP runs, so a draft can't be sent twice at once. */
  status: 'draft' | 'sending' | 'sent';
  sendingAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Goes up with every change of content, so a send can name exactly what was read. Missing = 0. */
  rev?: number;
  /** When someone (usually an LLM) asked the user to send it. Any change of content clears it. */
  sendRequestedAt?: Date | null;
  /** When a send ended without an answer, so the message may be out. No token can send it after that (SPEC §5.5). */
  sendUncertainAt?: Date | null;
  /** A reply whose address came from Reply-To and is not the sender's: the user is warned (SPEC §5.1). */
  replyToDiffers?: boolean;
  attachments?: DraftAttachment[];
}

/** An address that tokens with `sendTo: 'approved'` may send to (SPEC §5.5). Written by a login session only. */
export interface RecipientDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** Lowercased. Unique per user. */
  email: string;
  createdAt: Date;
}

/** How many messages a user's tokens sent on one day (UTC). */
export interface SendCountDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** "2026-01-31" */
  day: string;
  count: number;
  expiresAt: Date;
}

/** A message sent with a token. Apart from the draft, which that token could delete. */
export interface SendLogDoc {
  _id: ObjectId;
  userId: ObjectId;
  tokenId: ObjectId;
  draftId: ObjectId;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  /** File names. */
  attachments: string[];
  at: Date;
  /** 'unknown' = no answer came back: it may have gone out. */
  outcome: 'sent' | 'failed' | 'unknown';
}

/** Whose address is whose (SPEC §5.4). Only an address book: it never decides who mail can go to. */
export interface ContactDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** The name without capitals. Unique per user. */
  nameKey: string;
  /** As written. */
  name: string;
  /** Lowercased. */
  email: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A tracked conversation (SPEC §6). */
export interface ThreadDoc {
  _id: ObjectId;
  userId: ObjectId;
  mailboxId: ObjectId;
  /** Subject of the oldest message. Display only: nothing is ever matched by subject. */
  subject: string;
  participants: string[];
  /** Gmail's X-GM-THRID, as a string (it is a 64-bit number). null elsewhere. */
  gmThreadId: string | null;
  /** Every Message-ID seen in the conversation, including referenced ones that weren't found. Never empty. */
  knownMessageIds: string[];
  status: 'active' | 'paused';
  unread: boolean;
  messageCount: number;
  /** Date of the newest message. */
  lastActivityAt: Date;
  createdAt: Date;
  /** When the server last added messages; `updatedSince` filters on this, so a late, old-dated message isn't missed. */
  updatedAt: Date;
  /** Where the watcher was when the thread was paused; resuming reads on from there. */
  resumeFrom?: FolderCursor[];
}

/** One message of a tracked thread. Only visible through its thread document. */
export interface ThreadMessageDoc {
  _id: ObjectId;
  threadId: ObjectId;
  userId: ObjectId;
  mailboxId: ObjectId;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: string[];
  to: string[];
  cc: string[];
  date: Date | null;
  subject: string;
  /** Plain text, untrusted (SPEC §8.1). */
  text: string;
  folder: string;
  uid: number;
}

/** A position in a folder: everything up to `lastUid` has been looked at. */
export interface FolderCursor {
  folder: string;
  uidValidity: string;
  lastUid: number;
  /** When the folder was last read this far; used to read by date if UIDVALIDITY changes. */
  scannedAt: Date;
}

/** The watcher's cursor for one folder of a mailbox (SPEC §6.4). */
export interface WatchStateDoc extends FolderCursor {
  _id: ObjectId;
  userId: ObjectId;
  mailboxId: ObjectId;
  /** Bumped when the cursor is moved back, so a scan running meanwhile doesn't move it forward again. */
  rev: number;
}

export interface Collections {
  invites: Collection<InviteDoc>;
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  apiTokens: Collection<ApiTokenDoc>;
  oauthCodes: Collection<OAuthCodeDoc>;
  oauthRefreshTokens: Collection<OAuthRefreshTokenDoc>;
  mailboxes: Collection<MailboxDoc>;
  drafts: Collection<DraftDoc>;
  draftFiles: Collection<DraftFileDoc>;
  uploadGrants: Collection<UploadGrantDoc>;
  contacts: Collection<ContactDoc>;
  recipients: Collection<RecipientDoc>;
  sendCounts: Collection<SendCountDoc>;
  sendLog: Collection<SendLogDoc>;
  threads: Collection<ThreadDoc>;
  threadMessages: Collection<ThreadMessageDoc>;
  watchState: Collection<WatchStateDoc>;
}

export function collections(db: Db): Collections {
  return {
    invites: db.collection<InviteDoc>('invites'),
    users: db.collection<UserDoc>('users'),
    sessions: db.collection<SessionDoc>('sessions'),
    apiTokens: db.collection<ApiTokenDoc>('apiTokens'),
    oauthCodes: db.collection<OAuthCodeDoc>('oauthCodes'),
    oauthRefreshTokens: db.collection<OAuthRefreshTokenDoc>('oauthRefreshTokens'),
    mailboxes: db.collection<MailboxDoc>('mailboxes'),
    drafts: db.collection<DraftDoc>('drafts'),
    draftFiles: db.collection<DraftFileDoc>('draftFiles'),
    uploadGrants: db.collection<UploadGrantDoc>('uploadGrants'),
    contacts: db.collection<ContactDoc>('contacts'),
    recipients: db.collection<RecipientDoc>('recipients'),
    sendCounts: db.collection<SendCountDoc>('sendCounts'),
    sendLog: db.collection<SendLogDoc>('sendLog'),
    threads: db.collection<ThreadDoc>('threads'),
    threadMessages: db.collection<ThreadMessageDoc>('threadMessages'),
    watchState: db.collection<WatchStateDoc>('watchState'),
  };
}

/**
 * Creates the indexes the app relies on. Idempotent: safe to run on every startup.
 * No TTL index on invites: expired and used invites stay until the admin deletes them, so their history can be seen.
 */
export async function ensureIndexes(db: Db): Promise<void> {
  const c = collections(db);
  await Promise.all([
    c.invites.createIndex({ codeHash: 1 }, { unique: true, name: 'codeHash_unique' }),
    c.invites.createIndex({ createdAt: -1 }, { name: 'createdAt_desc' }),
    c.users.createIndex({ username: 1 }, { unique: true, name: 'username_unique' }),
    c.sessions.createIndex({ userId: 1 }, { name: 'userId' }),
    c.sessions.createIndex({ refreshHash: 1 }, { unique: true, name: 'refreshHash_unique' }),
    c.sessions.createIndex({ familyId: 1 }, { name: 'familyId' }),
    // Expired refresh tokens are useless, so MongoDB may delete them (unlike invites).
    c.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }),
    c.apiTokens.createIndex({ userId: 1 }, { name: 'userId' }),
    c.apiTokens.createIndex({ tokenHash: 1 }, { unique: true, name: 'tokenHash_unique' }),
    c.oauthCodes.createIndex({ codeHash: 1 }, { unique: true, name: 'codeHash_unique' }),
    c.oauthCodes.createIndex({ userId: 1 }, { name: 'userId' }),
    c.oauthCodes.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }),
    c.oauthRefreshTokens.createIndex({ tokenHash: 1 }, { unique: true, name: 'tokenHash_unique' }),
    c.oauthRefreshTokens.createIndex({ userId: 1 }, { name: 'userId' }),
    c.oauthRefreshTokens.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }),
    c.mailboxes.createIndex({ userId: 1, address: 1 }, { unique: true, name: 'userId_address_unique' }),
    c.drafts.createIndex({ userId: 1, updatedAt: -1 }, { name: 'userId_updatedAt' }),
    c.drafts.createIndex({ mailboxId: 1 }, { name: 'mailboxId' }),
    c.draftFiles.createIndex({ userId: 1, draftId: 1 }, { name: 'userId_draftId' }),
    c.draftFiles.createIndex({ userId: 1, mailboxId: 1 }, { name: 'userId_mailboxId' }),
    c.uploadGrants.createIndex({ secretHash: 1 }, { unique: true, name: 'secretHash_unique' }),
    c.uploadGrants.createIndex({ userId: 1, tokenId: 1 }, { name: 'userId_tokenId' }),
    c.uploadGrants.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }),
    c.contacts.createIndex({ userId: 1, nameKey: 1 }, { unique: true, name: 'userId_nameKey_unique' }),
    c.recipients.createIndex({ userId: 1, email: 1 }, { unique: true, name: 'userId_email_unique' }),
    // Unique: the daily limit relies on there being one count per day.
    c.sendCounts.createIndex({ userId: 1, day: 1 }, { unique: true, name: 'userId_day_unique' }),
    c.sendCounts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }),
    c.sendLog.createIndex({ userId: 1, at: -1 }, { name: 'userId_at' }),
    c.threads.createIndex({ userId: 1, lastActivityAt: -1 }, { name: 'userId_lastActivityAt' }),
    // Multikey and unique: two threads of one mailbox can't share a Message-ID, so two requests
    // tracking the same conversation at once end up with one thread.
    c.threads.createIndex({ userId: 1, mailboxId: 1, knownMessageIds: 1 }, { unique: true, name: 'mailbox_knownMessageIds_unique' }),
    c.threads.createIndex(
      { userId: 1, mailboxId: 1, gmThreadId: 1 },
      { unique: true, name: 'mailbox_gmThreadId_unique', partialFilterExpression: { gmThreadId: { $type: 'string' } } },
    ),
    c.threadMessages.createIndex({ userId: 1, threadId: 1, date: 1 }, { name: 'userId_threadId_date' }),
    c.threadMessages.createIndex({ userId: 1, mailboxId: 1, messageId: 1 }, { name: 'userId_mailboxId_messageId' }),
    // A thread holds a message once, however often the watcher reads it.
    c.threadMessages.createIndex(
      { threadId: 1, messageId: 1 },
      { unique: true, name: 'threadId_messageId_unique', partialFilterExpression: { messageId: { $type: 'string' } } },
    ),
    c.watchState.createIndex({ userId: 1, mailboxId: 1, folder: 1 }, { unique: true, name: 'mailbox_folder_unique' }),
  ]);
}
