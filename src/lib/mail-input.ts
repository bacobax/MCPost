import { z } from 'zod';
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

export const withinRecipients = (b: { to?: string[] | undefined; cc?: string[] | undefined; bcc?: string[] | undefined }) =>
  (b.to?.length ?? 0) + (b.cc?.length ?? 0) + (b.bcc?.length ?? 0) <= MAX_RECIPIENTS;
export const tooManyRecipients = { message: `at most ${MAX_RECIPIENTS} recipients in all` };

export const hasChange = (b: object) => Object.values(b).some((v) => v !== undefined);

export const trackFields = {
  mailboxId: objectIdString,
  messageId: z.string().trim().regex(MESSAGE_ID, 'must look like <id@host>'),
};
