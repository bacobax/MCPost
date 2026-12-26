import { z } from 'zod';
import type { SearchCriteria } from '../services/mail-reader.js';
import { MESSAGE_ID } from '../services/threads.js';
import { objectIdString } from './ids.js';

/**
 * What a draft or a tracked thread may be made from — SPEC §5, §6.2. Shared by the REST routes and
 * the MCP tools, so both refuse the same things.
 * Addresses are plain `user@host` (no display names), the subject is one line, and a draft has at most
 * 50 recipients in all: so no field can add a header line or a hidden recipient.
 */

export const MAX_RECIPIENTS = 50;
const address = z.string().trim().pipe(z.email().max(254));
const addresses = z.array(address).max(MAX_RECIPIENTS);
const subject = z.string().max(500).refine((s) => !/[\r\n]/.test(s), 'must be one line');
const text = z.string().max(200_000);
const messageId = z.string().regex(/^<[^<>\s]{1,500}>$/, 'must look like <id@host>');

export const draftFields = {
  to: addresses.min(1),
  cc: addresses.default([]),
  bcc: addresses.default([]),
  subject,
  text,
  replyTo: z.object({ messageId }).strict().optional(),
  saveToProvider: z.boolean().default(false),
};
export const draftPatchFields = {
  to: addresses.min(1).optional(),
  cc: addresses.optional(),
  bcc: addresses.optional(),
  subject: subject.optional(),
  text: text.optional(),
};
/** A reply or a forward: what the user writes; the rest comes from the original. */
export const replyFields = {
  text,
  all: z.boolean().default(false),
  saveToProvider: z.boolean().default(false),
};
export const forwardFields = {
  to: addresses.min(1),
  cc: addresses.default([]),
  bcc: addresses.default([]),
  text: text.default(''),
  saveToProvider: z.boolean().default(false),
  includeAttachments: z.boolean().default(true),
};

/** A file's name: one line, no path. */
export const filename = z
  .string()
  .trim()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex
  .refine((s) => !/[\x00-\x1f\x7f\\/]/.test(s), 'must be a file name, without a path');
/** Which attachment of which email. */
export const attachmentRef = {
  mailboxId: objectIdString,
  folder: z.string().trim().min(1).max(200),
  uid: z.number().int().min(1),
  index: z.number().int().min(0),
};

/**
 * One line of visible text; runs of spaces become one. Invisible characters could make two names look the
 * same, so they are refused, except the joiners some scripts and emoji need (keyOf in services/contacts.ts ignores those).
 */
const oneLine = z
  .string()
  .refine((s) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(s) && !/[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200c\u200d])\p{Cf}/u.test(s), 'must be one line of plain text')
  .overwrite((s) => s.trim().replace(/\s+/g, ' '));
/** A contact: whose address it is (SPEC §5.4). */
export const contactFields = { name: oneLine.min(1).max(100), email: address };
/** Part of a contact's name or address. */
export const contactQuery = oneLine.min(1).max(200);
export const MAX_CONTACTS_LISTED = 200;

/** The revision of a draft, as its view gives it. */
export const draftRev = z.number().int().min(0);

export const withinRecipients = (b: { to?: string[] | undefined; cc?: string[] | undefined; bcc?: string[] | undefined }) =>
  (b.to?.length ?? 0) + (b.cc?.length ?? 0) + (b.bcc?.length ?? 0) <= MAX_RECIPIENTS;
export const tooManyRecipients = { message: `at most ${MAX_RECIPIENTS} recipients in all` };

export const hasChange = (b: object) => Object.values(b).some((v) => v !== undefined);

/** Text for an IMAP search: one line, no control characters, so it can't end the command early. */
const term = z
  .string()
  .trim()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s), 'must be one line of plain text');

export const MAX_SEARCH_WORDS = 10;
/** Words to look for; "two words" in quotes count as one phrase. */
export const searchWords = (query: string | undefined): string[] =>
  [...(query ?? '').matchAll(/"([^"]*)"|([^\s"]+)/g)].map((m) => (m[1] ?? m[2] ?? '').trim()).filter(Boolean);

export const searchFields = {
  mailboxId: objectIdString.optional(),
  folder: term.optional(),
  query: term.refine((q) => searchWords(q).length <= MAX_SEARCH_WORDS, `at most ${MAX_SEARCH_WORDS} words`).optional(),
  from: term.optional(),
  to: term.optional(),
  subject: term.optional(),
  since: z.iso.date().optional(),
  before: z.iso.date().optional(),
  unread: z.boolean().default(false),
  limit: z.number().int().min(1).max(50).default(20),
};
export const folderNeedsMailbox = (b: { folder?: string | undefined; mailboxId?: string | undefined }) =>
  b.folder === undefined || b.mailboxId !== undefined;
export const folderNeedsMailboxMessage = { message: 'folder needs a mailboxId' };

/** What the search service takes, from the fields above. */
export function searchCriteria(b: {
  query?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  subject?: string | undefined;
  since?: string | undefined;
  before?: string | undefined;
  unread: boolean;
}): SearchCriteria {
  return {
    words: searchWords(b.query),
    from: b.from,
    to: b.to,
    subject: b.subject,
    since: b.since ? new Date(b.since) : undefined,
    before: b.before ? new Date(b.before) : undefined,
    unread: b.unread,
  };
}

export const MAX_BATCH_MESSAGES = 20;
/** Messages to read in one call. The folder is required: a uid means nothing without it. */
export const messageRefs = z
  .array(z.object({ mailboxId: objectIdString, folder: term, uid: z.number().int().min(1) }).strict())
  .min(1)
  .max(MAX_BATCH_MESSAGES);

export const MAX_ORGANIZE_MESSAGES = 50;
export const organizeRefs = z
  .array(z.object({ mailboxId: objectIdString, folder: term, uid: z.number().int().min(1) }).strict())
  .min(1)
  .max(MAX_ORGANIZE_MESSAGES);
/** A destination folder, as the folder list gives it. */
export const destination = term;

export const trackFields = {
  mailboxId: objectIdString,
  messageId: z.string().trim().regex(MESSAGE_ID, 'must look like <id@host>'),
};
