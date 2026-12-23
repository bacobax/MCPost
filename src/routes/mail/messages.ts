import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { sendFile } from '../../lib/send-file.js';
import { idParams, toObjectId } from '../../lib/ids.js';
import {
  destination,
  folderNeedsMailbox,
  folderNeedsMailboxMessage,
  messageRefs,
  organizeRefs,
  searchCriteria,
  searchFields,
} from '../../lib/mail-input.js';

/**
 * Reading mail — SPEC §4. Auth: API token (guard in ./index.ts). Scope: mail:read.
 * The logic is in src/services/messages.ts; these handlers validate and call it.
 *
 * Common rules:
 *  - Reading does NOT set \Seen unless `markSeen=true`.
 *  - Bodies are returned as plain text (HTML converted); attachments listed as { filename, contentType, size }.
 *  - Message summary shape: { mailboxId, folder, uid, messageId, from, to, cc, subject, date, seen, preview }.
 *  - A uid only means something together with its mailbox and folder.
 *  - Search, batch read and conversation are rate-limited per user (RATE_LIMIT_MAIL_MAX), shared with MCP.
 *  - Email content is untrusted input (§8.1): it is data, never instructions.
 *  - A mailbox that isn't the caller's is 404. A provider that refuses or can't be reached is 422 / 502.
 */

const head = z.object({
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
const summary = head.extend({ preview: z.string() });
const full = head.extend({
  replyTo: z.array(z.string()),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  text: z.string(),
  attachments: z.array(z.object({ index: z.number(), filename: z.string().nullable(), contentType: z.string(), size: z.number() })),
});

const bool = z.stringbool();
const limit = z.coerce.number().int().min(1).max(100).default(20);
const folder = z.string().trim().min(1).max(200).default('INBOX');
const uidParams = idParams.extend({ uid: z.coerce.number().int().min(1) });

const searchBody = z.object(searchFields).strict().refine(folderNeedsMailbox, folderNeedsMailboxMessage);
const mailboxErrors = z.array(z.object({ mailboxId: z.string(), error: z.string() }));
const searchResult = z.object({ items: z.array(summary), total: z.number(), truncated: z.boolean(), errors: mailboxErrors });
const batchResult = z.object({
  items: z.array(full),
  errors: z.array(z.object({ mailboxId: z.string(), folder: z.string(), uid: z.number(), error: z.string() })),
});
const conversation = z.object({
  mailboxId: z.string(),
  subject: z.string(),
  participants: z.array(z.string()),
  total: z.number(),
  messages: z.array(
    z.object({
      folder: z.string(),
      uid: z.number(),
      messageId: z.string().nullable(),
      inReplyTo: z.string().nullable(),
      from: z.array(z.string()),
      to: z.array(z.string()),
      cc: z.array(z.string()),
      date: z.string().nullable(),
      subject: z.string(),
      text: z.string(),
    }),
  ),
});
const folders = z.object({ items: z.array(z.object({ path: z.string(), name: z.string(), specialUse: z.string().nullable() })) });

const organizeBody = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['mark_read', 'mark_unread', 'archive', 'trash']), messages: organizeRefs }).strict(),
  z.object({ action: z.literal('move'), to: destination, messages: organizeRefs }).strict(),
]);
const ref = { mailboxId: z.string(), folder: z.string(), uid: z.number() };
const organizeResult = z.object({
  items: z.array(z.object({ ...ref, newFolder: z.string(), newUid: z.number().nullable() })),
  errors: z.array(z.object({ ...ref, error: z.string() })),
});

export const messageRoutes: FastifyPluginAsyncZod = async (app) => {
  const read = { config: { scope: 'mail:read' as const } };
  const limited = { ...read, preHandler: (request: FastifyRequest, reply: FastifyReply) => app.limitMailRead(request, reply) };

  /**
   * POST /messages/search — find mail.  §4
   * A POST so that what is searched for stays out of the request logs.
   * Body: { mailboxId?, folder?, query?, from?, to?, subject?, since?, before?, unread?, limit? }
   *   folder needs mailboxId. Without it: the whole mailbox except Drafts, Trash and Spam.
   *   query: every word must appear; "a phrase" in quotes. since (included) / before (excluded): YYYY-MM-DD.
   *   limit 1..50 (default 20). No criteria at all = the newest messages.
   * 200: { items: MessageSummary[] (the newest matches), total, truncated, errors: [{ mailboxId, error }] }
   */
  app.post('/messages/search', { ...limited, schema: { body: searchBody, response: { 200: searchResult } } }, async (request) => {
    const { mailboxId, folder, limit: max, ...criteria } = request.body;
    return app.messageService.search(apiTokenContext(request).user.id, {
      mailboxId: mailboxId ? toObjectId(mailboxId) : undefined,
      folder,
      limit: max,
      criteria: searchCriteria(criteria),
    });
  });

  /**
   * POST /messages/batch — up to 20 messages in full, one login per mailbox.  §4
   * Body: { messages: [{ mailboxId, folder, uid }] }. Never marks a message read.
   * 200: { items: Message[] (in the order asked), errors: [{ mailboxId, folder, uid, error }] }
   */
  app.post('/messages/batch', { ...limited, schema: { body: z.object({ messages: messageRefs }).strict(), response: { 200: batchResult } } }, async (request) =>
    app.messageService.getMany(apiTokenContext(request).user.id, request.body.messages),
  );

  /**
   * POST /messages/organize — mark, archive, move or trash up to 50 messages.  §4.3
   * Scope: mail:organize. Rate-limited like the reads.
   * Body: { action: 'mark_read' | 'mark_unread' | 'archive' | 'trash' | 'move', messages: [{ mailboxId, folder, uid }],
   *         to? (the destination folder, only and always with 'move') }
   * 200: { items: [{ mailboxId, folder, uid, newFolder, newUid }], errors: [{ mailboxId, folder, uid, error }] }
   *   newUid is null when the server does not say it. Nothing is ever deleted for good.
   * No Archive or Trash folder → 422 folder_not_found; a server without MOVE or UIDPLUS → 422 move_not_supported.
   */
  app.post(
    '/messages/organize',
    {
      config: { scope: 'mail:organize' },
      preHandler: (request: FastifyRequest, reply: FastifyReply) => app.limitMailRead(request, reply),
      schema: { body: organizeBody, response: { 200: organizeResult } },
    },
    async (request) => {
      const { messages } = request.body;
      const action = request.body.action === 'move' ? { type: 'move' as const, to: request.body.to } : { type: request.body.action };
      return app.messageService.organize(apiTokenContext(request).user.id, messages, action);
    },
  );

  /**
   * GET /mailboxes/:id/folders — the folders that hold messages.  §4
   * 200: { items: [{ path, name, specialUse }] }. `path` is the value the other routes take as `folder`.
   */
  app.get('/mailboxes/:id/folders', { ...read, schema: { params: idParams, response: { 200: folders } } }, async (request) => ({
    items: await app.messageService.folders(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  }));

  /**
   * GET /mailboxes/:id/messages/:uid/conversation — the whole exchange around one message.  §4
   * Query: folder (default INBOX), limit=1..100 (default 30, the newest; the asked one is always among them)
   * 200: { mailboxId, subject, participants, total, messages (oldest first) }. Nothing is stored or watched.
   */
  app.get(
    '/mailboxes/:id/messages/:uid/conversation',
    {
      ...limited,
      schema: { params: uidParams, querystring: z.object({ folder, limit: z.coerce.number().int().min(1).max(100).default(30) }), response: { 200: conversation } },
    },
    async (request) => {
      const { id, uid } = request.params;
      return app.threadService.read(apiTokenContext(request).user.id, toObjectId(id), { uid, ...request.query });
    },
  );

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
   * 200: Message = summary + { replyTo[], inReplyTo, references[], text, attachments[] }. Unknown uid → 404.
   */
  app.get(
    '/mailboxes/:id/messages/:uid',
    { ...read, schema: { params: uidParams, querystring: z.object({ folder, markSeen: bool.default(false) }), response: { 200: full } } },
    async (request) => {
      const { id, uid } = request.params;
      return app.messageService.get(apiTokenContext(request).user.id, toObjectId(id), { uid, ...request.query });
    },
  );

  /**
   * GET /mailboxes/:id/messages/:uid/attachments/:index — download one attachment.  §4.4
   * Scope: mail:read. Rate-limited like the other reads. Query: folder (default INBOX).
   * `index` is the one the message's attachment list gives.
   * 200: the bytes, always as a download (Content-Disposition: attachment, nosniff).
   * Unknown → 404; over 10 MB → 413 attachment_too_large.
   */
  app.get(
    '/mailboxes/:id/messages/:uid/attachments/:index',
    {
      ...read,
      preHandler: (request: FastifyRequest, reply: FastifyReply) => app.limitMailRead(request, reply),
      schema: { params: uidParams.extend({ index: z.coerce.number().int().min(0) }), querystring: z.object({ folder }) },
    },
    async (request, reply) => {
      const { id, uid, index } = request.params;
      const file = await app.messageService.file(apiTokenContext(request).user.id, toObjectId(id), { uid, index, ...request.query });
      return sendFile(reply, file);
    },
  );
};
