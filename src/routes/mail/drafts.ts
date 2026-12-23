import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { idParams, objectIdString, toObjectId } from '../../lib/ids.js';
import {
  draftFields,
  draftPatchFields,
  draftRev,
  forwardFields,
  hasChange,
  replyFields,
  tooManyRecipients,
  withinRecipients,
} from '../../lib/mail-input.js';

/**
 * Drafts — SPEC §5. Auth: API token (guard in ./index.ts). The logic is in src/services/drafts.ts.
 *
 * No API token can send. These routes write drafts and ask for one to be sent; sending itself is
 * POST /me/drafts/:id/send, with the user's login session (src/routes/me.ts).
 * Draft shape: { id, mailboxId, to, cc, bcc, subject, text, inReplyTo, references, savedToProvider,
 *                status: 'draft' | 'sent', updatedAt, rev, sendRequestedAt, replyToDiffers, rendered }
 *   `rev` goes up with every change; `sendRequestedAt` is set while the user is asked to send it.
 *   `rendered` = the draft as ready-to-copy text (headers + body).
 * What a draft may contain is in src/lib/mail-input.ts, shared with the MCP tools.
 */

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
  rev: z.number(),
  sendRequestedAt: z.string().nullable(),
  replyToDiffers: z.boolean(),
  rendered: z.string(),
});

const originalParams = idParams.extend({ uid: z.coerce.number().int().min(1) });
const folder = z.string().trim().min(1).max(200).default('INBOX');
const replyBody = z.object({ folder, ...replyFields }).strict();
const forwardBody = z.object({ folder, ...forwardFields }).strict().refine(withinRecipients, tooManyRecipients);

const createBody = z.object(draftFields).strict().refine(withinRecipients, tooManyRecipients);

const patchBody = z
  .object({ ...draftPatchFields, rev: draftRev.optional() })
  .strict()
  .refine(({ rev: _rev, ...patch }) => hasChange(patch), { message: 'send at least one field to change' })
  .refine(withinRecipients, tooManyRecipients);

export const draftRoutes: FastifyPluginAsyncZod = async (app) => {
  const write = { config: { scope: 'drafts:write' as const } };
  const svc = () => app.draftService;
  // Replying reads the original and quotes it, so it takes mail:read too, and counts as a read.
  const answer = {
    config: { scope: 'drafts:write' as const, alsoScope: 'mail:read' as const },
    preHandler: (request: FastifyRequest, reply: FastifyReply) => app.limitMailRead(request, reply),
  };

  /**
   * POST /mailboxes/:id/messages/:uid/reply — draft a reply.  §5.1
   * Scopes: drafts:write and mail:read. Sends nothing.
   * Body: { folder? (default INBOX), text, all? (reply to everyone), saveToProvider? }
   * The server fills in the recipients (Reply-To, else From), "Re: " subject, the quoted original,
   * In-Reply-To and References.
   * 201: Draft & { skippedAddresses[] }   Unknown message → 404; nobody to reply to → 422 no_reply_address.
   */
  app.post(
    '/mailboxes/:id/messages/:uid/reply',
    { ...answer, schema: { params: originalParams, body: replyBody, response: { 201: draftView.extend({ skippedAddresses: z.array(z.string()) }) } } },
    async (request, reply) => {
      const { id, uid } = request.params;
      const draft = await svc().reply(apiTokenContext(request).user.id, toObjectId(id), { uid, ...request.body });
      return reply.code(201).send(draft);
    },
  );

  /**
   * POST /mailboxes/:id/messages/:uid/forward — draft a forward.  §5.1
   * Scopes: drafts:write and mail:read. Sends nothing.
   * Body: { folder? (default INBOX), to[], cc?[], bcc?[], text?, saveToProvider? }
   * "Fwd: " subject and the original below the text. Its attachments are NOT copied.
   * 201: Draft & { attachmentsOmitted }
   */
  app.post(
    '/mailboxes/:id/messages/:uid/forward',
    { ...answer, schema: { params: originalParams, body: forwardBody, response: { 201: draftView.extend({ attachmentsOmitted: z.number() }) } } },
    async (request, reply) => {
      const { id, uid } = request.params;
      const draft = await svc().forward(apiTokenContext(request).user.id, toObjectId(id), { uid, ...request.body });
      return reply.code(201).send(draft);
    },
  );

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
   * Body: any of { to, cc, bcc, subject, text } (at least one), and optionally rev
   * With `rev`, a draft that has changed since → 409 draft_changed, and nothing is written.
   * An edit withdraws a pending send request.
   * The edited draft keeps at most 50 recipients in all, else 400 validation_failed.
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
   * POST /drafts/:id/send-request — ask the user to send this draft. Sends nothing.  §5
   * The draft then waits in the web app, where only the user's login can send it
   * (POST /me/drafts/:id/send). Any later change to the draft withdraws the request.
   * 200: Draft (with sendRequestedAt)     Already sent or being sent → 409 draft_not_sendable.
   */
  app.post(
    '/drafts/:id/send-request',
    { ...write, schema: { params: idParams, response: { 200: draftView } } },
    async (request) => svc().requestSend(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  );

  /**
   * DELETE /drafts/:id/send-request — withdraw the request; the draft stays.  §5
   * 200: Draft     Already sent or being sent → 409 draft_not_sendable.
   */
  app.delete(
    '/drafts/:id/send-request',
    { ...write, schema: { params: idParams, response: { 200: draftView } } },
    async (request) => svc().cancelSendRequest(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  );
};
