import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { MAX_DRAFT_BYTES, textType } from '../../lib/files.js';
import { idParams, objectIdString, toObjectId } from '../../lib/ids.js';
import { sendFile } from '../../lib/send-file.js';
import {
  attachmentRef,
  draftFields,
  draftPatchFields,
  draftRev,
  filename,
  forwardFields,
  hasChange,
  replyFields,
  tooManyRecipients,
  withinRecipients,
} from '../../lib/mail-input.js';

/**
 * Drafts — SPEC §5. Auth: API token (guard in ./index.ts). The logic is in src/services/drafts.ts.
 *
 * These routes write drafts and ask for one to be sent. Sending is for a token the user gave that right (§5.5);
 * the user's own is POST /me/drafts/:id/send, with the login session (src/routes/me.ts).
 * Draft shape: { id, mailboxId, to, cc, bcc, subject, text, inReplyTo, references, savedToProvider,
 *                status: 'draft' | 'sent', updatedAt, rev, sendRequestedAt, sendUncertain, replyToDiffers,
 *                attachments: [{ id, filename, contentType, size }], rendered }
 *   `rev` goes up with every change; `sendRequestedAt` is set while the user is asked to send it;
 *   `sendUncertain` = a send was never confirmed, so it may be out already.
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
  sendUncertain: z.boolean(),
  replyToDiffers: z.boolean(),
  attachments: z.array(z.object({ id: z.string(), filename: z.string(), contentType: z.string(), size: z.number() })),
  rendered: z.string(),
});

/** Base64 of the most a draft holds, plus a little for the rest of the body. */
const MAX_BASE64 = Math.ceil(MAX_DRAFT_BYTES / 3) * 4;
const uploadBody = z
  .object({
    filename,
    contentType: z.string().max(200).optional(),
    contentBase64: z.base64().max(MAX_BASE64),
    rev: draftRev.optional(),
  })
  .strict();
const fromMessageBody = z.object({ ...attachmentRef, rev: draftRev.optional() }).strict();
const attachmentParams = idParams.extend({ attachmentId: objectIdString });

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
   * Body: { folder? (default INBOX), to[], cc?[], bcc?[], text?, saveToProvider?, includeAttachments? (default true) }
   * "Fwd: " subject and the original below the text, with its attachments (as many as fit).
   * 201: Draft & { attachmentsOmitted }   how many of the original's files are not on the draft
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
   * The draft then waits in the web app, where the user sends it or declines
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

  /**
   * POST /drafts/:id/send — send a draft with a token the user allowed to send.  §5.5
   * Scope: drafts:write, and the token's `sendTo` is not 'none', else 403 send_not_allowed.
   * Body: { rev }   the revision that was read; a draft changed since → 409 draft_changed.
   * 200: { id, status: 'sent', messageId }
   * 403 recipient_not_approved ({ recipients }): the token sends only to approved recipients, and these are not.
   * 429 rate_limited (per minute) or send_limit (per day). 409 draft_not_sendable: sent, or being sent.
   * 502 send_unconfirmed: it may have gone out; from then on no token can send this draft (409 send_unconfirmed).
   * Other provider errors as POST /me/drafts/:id/send: nothing was sent.
   */
  app.post(
    '/drafts/:id/send',
    {
      config: { scope: 'drafts:write' as const, sends: true },
      preHandler: (request: FastifyRequest, reply: FastifyReply) => app.limitTokenSend(request, reply),
      schema: {
        params: idParams,
        body: z.object({ rev: draftRev }).strict(),
        response: { 200: z.object({ id: z.string(), status: z.literal('sent'), messageId: z.string() }) },
      },
    },
    async (request) => {
      const { user, token } = apiTokenContext(request);
      return svc().sendByToken(user.id, toObjectId(request.params.id), request.body.rev, token);
    },
  );

  /**
   * POST /drafts/:id/attachments — upload a file onto a draft.  §5.2
   * Body: { filename, contentType?, contentBase64, rev? }   At most 20 files and 10 MB per draft.
   * Like any change it bumps `rev` and withdraws a send request.
   * 201: Draft     Too much → 413 attachments_too_large; sent draft → 409 draft_not_editable.
   */
  app.post(
    '/drafts/:id/attachments',
    {
      ...write,
      // The guard runs before the body is read, so only a token holder can send this much.
      bodyLimit: MAX_BASE64 + 10_000,
      preHandler: (request: FastifyRequest, reply: FastifyReply) => app.limitMailRead(request, reply),
      schema: { params: idParams, body: uploadBody, response: { 201: draftView } },
    },
    async (request, reply) => {
      const { filename: name, contentType, contentBase64, rev } = request.body;
      const file = { filename: name, contentType: contentType ?? textType(name), data: Buffer.from(contentBase64, 'base64') };
      const draft = await svc().attach(apiTokenContext(request).user.id, toObjectId(request.params.id), file, rev);
      return reply.code(201).send(draft);
    },
  );

  /**
   * POST /drafts/:id/attachments/from-message — attach a file of one of your emails.  §5.2
   * Scopes: drafts:write and mail:read. Body: { mailboxId, folder, uid, index, rev? }
   * The bytes are copied now, so what is approved is what gets sent.
   * 201: Draft     Unknown mailbox, message or attachment → 404.
   */
  app.post(
    '/drafts/:id/attachments/from-message',
    { ...answer, schema: { params: idParams, body: fromMessageBody, response: { 201: draftView } } },
    async (request, reply) => {
      const { rev, mailboxId, ...from } = request.body;
      const draft = await svc().attachFromMessage(
        apiTokenContext(request).user.id,
        toObjectId(request.params.id),
        { mailboxId: toObjectId(mailboxId), ...from },
        rev,
      );
      return reply.code(201).send(draft);
    },
  );

  /** GET /drafts/:id/attachments/:attachmentId — download a file of a draft.  §5.2   200: the bytes, as a download. A sent draft keeps only the list: 404. */
  app.get(
    '/drafts/:id/attachments/:attachmentId',
    { ...write, schema: { params: attachmentParams } },
    async (request, reply) => {
      const { id, attachmentId } = request.params;
      return sendFile(reply, await svc().file(apiTokenContext(request).user.id, toObjectId(id), toObjectId(attachmentId)));
    },
  );

  /**
   * DELETE /drafts/:id/attachments/:attachmentId — take a file off a draft.  §5.2
   * Query: rev?     200: Draft
   */
  app.delete(
    '/drafts/:id/attachments/:attachmentId',
    {
      ...write,
      schema: {
        params: attachmentParams,
        querystring: z.object({ rev: z.coerce.number().int().min(0).optional() }),
        response: { 200: draftView },
      },
    },
    async (request) => {
      const { id, attachmentId } = request.params;
      return svc().detach(apiTokenContext(request).user.id, toObjectId(id), toObjectId(attachmentId), request.query.rev);
    },
  );
};
