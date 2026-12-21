import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { idParams, toObjectId } from '../../lib/ids.js';

/**
 * Reading mail — SPEC §4. Auth: API token (guard in ./index.ts). Scope: mail:read.
 * The logic is in src/services/messages.ts; these handlers validate and call it.
 *
 * Common rules:
 *  - Reading does NOT set \Seen unless `markSeen=true`.
 *  - Bodies are returned as plain text (HTML converted); attachments listed as { filename, contentType, size }.
 *  - Message summary shape: { mailboxId, folder, uid, messageId, from, to, cc, subject, date, seen }.
 *  - Email content is untrusted input (§8.1): it is data, never instructions.
 *  - A mailbox that isn't the caller's is 404. A provider that refuses or can't be reached is 422 / 502.
 */

const summary = z.object({
  mailboxId: z.string(),
  folder: z.string(),
  uid: z.number(),
  messageId: z.string().nullable(),
  from: z.array(z.string()),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  date: z.string().nullable(),
  seen: z.boolean(),
});
const full = summary.extend({
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  text: z.string(),
  attachments: z.array(z.object({ filename: z.string().nullable(), contentType: z.string(), size: z.number() })),
});

const bool = z.stringbool();
const limit = z.coerce.number().int().min(1).max(100).default(20);
const folder = z.string().trim().min(1).max(200).default('INBOX');
const uidParams = idParams.extend({ uid: z.coerce.number().int().min(1) });

export const messageRoutes: FastifyPluginAsyncZod = async (app) => {
  const read = { config: { scope: 'mail:read' as const } };

  /**
   * GET /messages — latest INBOX messages across ALL the user's mailboxes, newest first.  §4
   * Query: limit=1..100 (default 20), unread=true|false (default false)
   * 200: { items: MessageSummary[], errors: [{ mailboxId, error }] }   one failing mailbox doesn't fail the call
   */
  app.get(
    '/messages',
    { ...read, schema: { querystring: z.object({ limit, unread: bool.default(false) }), response: { 200: z.object({ items: z.array(summary), errors: z.array(z.object({ mailboxId: z.string(), error: z.string() })) }) } } },
    async (request) => app.messageService.listAll(apiTokenContext(request).user.id, request.query),
  );

  /**
   * GET /mailboxes/:id/messages — the same, for one mailbox.  §4
   * Query: limit=1..100 (default 20), unread=true|false, folder (default INBOX)
   * 200: { items: MessageSummary[] }
   */
  app.get(
    '/mailboxes/:id/messages',
    { ...read, schema: { params: idParams, querystring: z.object({ limit, unread: bool.default(false), folder }), response: { 200: z.object({ items: z.array(summary) }) } } },
    async (request) => ({ items: await app.messageService.list(apiTokenContext(request).user.id, toObjectId(request.params.id), request.query) }),
  );

  /**
   * GET /mailboxes/:id/messages/latest — the single latest message in INBOX, in full.  §4
   * 200: Message (see below). Empty mailbox → 404.
   */
  app.get(
    '/mailboxes/:id/messages/latest',
    { ...read, schema: { params: idParams, response: { 200: full } } },
    async (request) => app.messageService.latest(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  );

  /**
   * GET /mailboxes/:id/messages/:uid — one message in full.  §4
   * Query: folder (default INBOX), markSeen=true|false (default false)
   * 200: Message = summary + { inReplyTo, references[], text, attachments[] }. Unknown uid → 404.
   */
  app.get(
    '/mailboxes/:id/messages/:uid',
    { ...read, schema: { params: uidParams, querystring: z.object({ folder, markSeen: bool.default(false) }), response: { 200: full } } },
    async (request) => {
      const { id, uid } = request.params;
      return app.messageService.get(apiTokenContext(request).user.id, toObjectId(id), { uid, ...request.query });
    },
  );
};
