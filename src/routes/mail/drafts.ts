import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { idParams, objectIdString, toObjectId } from '../../lib/ids.js';
import { rateLimitHook } from '../../plugins/rate-limit.js';

/**
 * Drafts — SPEC §5. Auth: API token (guard in ./index.ts). The logic is in src/services/drafts.ts.
 *
 * LLMs can only draft: sending exists on REST only, needs `mail:send`, and is never an MCP tool.
 * Draft shape: { id, mailboxId, to, cc, bcc, subject, text, inReplyTo, references, savedToProvider,
 *                status: 'draft' | 'sent', updatedAt, rendered }
 *   `rendered` = the draft as ready-to-copy text (headers + body).
 * Addresses are plain `user@host` (no display names), the subject is one line, and a draft has at most
 * 50 recipients in all: so no field can add a header line or a hidden recipient.
 */

const MAX_RECIPIENTS = 50;
const address = z.string().trim().pipe(z.email().max(254));
const addresses = z.array(address).max(MAX_RECIPIENTS);
const subject = z.string().max(500).refine((s) => !/[\r\n]/.test(s), 'must be one line');
const text = z.string().max(200_000);
const messageId = z.string().regex(/^<[^<>\s]{1,500}>$/, 'must look like <id@host>');

const draftView = z.object({
  id: z.string(),
  mailboxId: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  savedToProvider: z.boolean(),
  status: z.enum(['draft', 'sent']),
  updatedAt: z.string(),
  rendered: z.string(),
});

const total = (b: { to?: string[] | undefined; cc?: string[] | undefined; bcc?: string[] | undefined }) =>
  (b.to?.length ?? 0) + (b.cc?.length ?? 0) + (b.bcc?.length ?? 0) <= MAX_RECIPIENTS;
const totalMsg = { message: `at most ${MAX_RECIPIENTS} recipients in all` };

const createBody = z
  .object({
    to: addresses.min(1),
    cc: addresses.default([]),
    bcc: addresses.default([]),
    subject,
    text,
    replyTo: z.object({ messageId }).strict().optional(),
    saveToProvider: z.boolean().default(false),
  })
  .strict()
  .refine(total, totalMsg);

const patchBody = z
  .object({ to: addresses.min(1), cc: addresses, bcc: addresses, subject, text })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'send at least one field to change' })
  .refine(total, totalMsg);

export const draftRoutes: FastifyPluginAsyncZod = async (app) => {
  const write = { config: { scope: 'drafts:write' as const } };
  const svc = () => app.draftService;

  /**
   * POST /mailboxes/:id/drafts — write a draft from this mailbox.  §5
   * Body: { to[], cc?[], bcc?[], subject, text, replyTo?: { messageId }, saveToProvider?: boolean }
   *  - Always stored in MCPost and returned with `rendered`. From is the mailbox's address.
   *  - saveToProvider=true → IMAP APPEND to the \Drafts special-use folder with the \Draft flag.
   *    No \Drafts folder → 422 folder_not_found, and nothing is stored.
   *  - replyTo → In-Reply-To is that Message-ID; References is its chain when the message is found in INBOX.
   * 201: Draft. Another user's mailbox → 404 (also a mailbox removed meanwhile; nothing is kept then).
   */
  app.post(
    '/mailboxes/:id/drafts',
    { ...write, schema: { params: idParams, body: createBody, response: { 201: draftView } } },
    async (request, reply) => {
      const draft = await svc().create(apiTokenContext(request).user.id, toObjectId(request.params.id), request.body);
      return reply.code(201).send(draft);
    },
  );

  /**
   * GET /drafts — the user's drafts, newest first.  §5
   * Query: mailboxId?, status? ('draft' | 'sent')
   * 200: { items: Draft[] }
   */
  app.get(
    '/drafts',
    {
      ...write,
      schema: {
        querystring: z.object({ mailboxId: objectIdString.optional(), status: z.enum(['draft', 'sent']).optional() }),
        response: { 200: z.object({ items: z.array(draftView) }) },
      },
    },
    async (request) => {
      const { mailboxId, status } = request.query;
      return { items: await svc().list(apiTokenContext(request).user.id, { mailboxId: mailboxId ? toObjectId(mailboxId) : undefined, status }) };
    },
  );

  /**
   * GET /drafts/:id — one draft.  §5
   * 200: Draft
   */
  app.get(
    '/drafts/:id',
    { ...write, schema: { params: idParams, response: { 200: draftView } } },
    async (request) => svc().get(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  );

  /**
   * PATCH /drafts/:id — edit a draft.  §5
   * Body: any of { to, cc, bcc, subject, text } (at least one)
   * If saved to the provider, the old copy in \Drafts is replaced (APPEND new, delete old UID).
   * Sent drafts, or one being sent, can't be edited → 409 draft_not_editable.
   * 200: Draft
   */
  app.patch(
    '/drafts/:id',
    { ...write, schema: { params: idParams, body: patchBody, response: { 200: draftView } } },
    async (request) => svc().update(apiTokenContext(request).user.id, toObjectId(request.params.id), request.body),
  );

  /**
   * DELETE /drafts/:id — delete a draft (and its copy in the provider's \Drafts). 204.  §5
   * If the provider can't be reached the draft is still deleted here (a warning is logged).
   * Being sent right now → 409 draft_not_editable.
   */
  app.delete(
    '/drafts/:id',
    { ...write, schema: { params: idParams } },
    async (request, reply) => {
      await svc().remove(apiTokenContext(request).user.id, toObjectId(request.params.id));
      return reply.code(204).send();
    },
  );

  /**
   * POST /drafts/:id/send — send over SMTP.  §5
   * Scope: mail:send   REST ONLY — never registered as an MCP tool.   Rate-limited per user.
   * After sending: append to \Sent unless the provider does it itself (Gmail does);
   * remove the provider draft copy; status → 'sent'.
   * 200: { id, status: 'sent', messageId }
   * Already sent or being sent → 409 draft_not_sendable. The provider refusing the recipients → 422
   * send_rejected, refusing the login → 422 mailbox_login_failed, unreachable → 502. In all three
   * nothing was sent and the draft stays a draft. (A timeout can leave it unknown whether the
   * provider took the message: check Sent before retrying.)
   */
  app.post(
    '/drafts/:id/send',
    {
      config: { scope: 'mail:send', restOnly: true },
      preHandler: rateLimitHook(
        app,
        'drafts-send',
        app.config.rateLimit.authMax,
        app.config.rateLimit.window,
        (request) => request.user?.id.toHexString() ?? request.ip,
      ),
      schema: {
        params: idParams,
        response: { 200: z.object({ id: z.string(), status: z.literal('sent'), messageId: z.string() }) },
      },
    },
    async (request) => svc().send(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  );
};
