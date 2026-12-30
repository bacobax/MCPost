/** Response shapes, as documented above each handler in src/routes/. */
export interface Mailbox {
  id: string;
  provider: 'gmail' | 'aruba' | 'icloud';
  address: string;
  label: string | null;
  watching: boolean;
}

export interface Summary {
  mailboxId: string;
  folder: string;
  uid: number;
  messageId: string | null;
  from: string[];
  subject: string;
  date: string | null;
  seen: boolean;
  /** The first words of the text. Untrusted, like all of the message. */
  preview?: string;
}

/** POST /messages/organize: what moved, and what could not. */
export interface Organized {
  items: { newFolder: string; newUid: number | null }[];
  errors: { error: string }[];
}

export interface Message extends Summary {
  to: string[];
  text: string;
  attachments: { index: number; filename: string | null; contentType: string; size: number }[];
}

export interface ThreadSummary {
  id: string;
  subject: string;
  participants: string[];
  status: 'active' | 'paused';
  unread: boolean;
  messageCount: number;
  lastActivityAt: string;
  mailboxId: string;
}

export interface Thread extends ThreadSummary {
  messages: { messageId: string | null; from: string[]; to: string[]; date: string | null; subject: string; text: string }[];
}

export interface Draft {
  id: string;
  mailboxId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  savedToProvider: boolean;
  status: 'draft' | 'sent';
  updatedAt: string;
  /** Names this exact content: sending and editing give it back. */
  rev: number;
  /** Set while an assistant is asking for the draft to be sent. */
  sendRequestedAt: string | null;
  /** A send was never confirmed: the message may be out already. */
  sendUncertain: boolean;
  /** A reply going to a Reply-To address other than the sender's. */
  replyToDiffers: boolean;
  attachments: { id: string; filename: string; contentType: string; size: number }[];
  rendered: string;
}

export interface Contact {
  id: string;
  name: string;
  email: string;
  /** Tokens limited to approved recipients may send here. */
  approved: boolean;
}

/** Who a token may send mail to. */
export type SendTo = 'none' | 'approved' | 'anyone';

export interface Recipient {
  id: string;
  email: string;
}

/** GET /me/send-log */
export interface SentByToken {
  id: string;
  tokenName: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  attachments: string[];
  at: string;
  outcome: 'sent' | 'failed' | 'unknown';
}

/** PUT /contacts: `previousEmail` is the address the save replaced. */
export interface SavedContact extends Contact {
  created: boolean;
  previousEmail: string | null;
}

export interface ApiToken {
  id: string;
  name: string;
  scopes: string[];
  sendTo: SendTo;
  prefix: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  /** For an app connected with OAuth: the host that identifies it. */
  appHost: string | null;
}

/** What "Reply as draft" hands to the drafts screen. */
export interface Reply {
  mailboxId: string;
  to: string;
  subject: string;
  messageId: string | null;
}
