import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { idParams, objectIdString, toObjectId } from '../../lib/ids.js';
import { rateLimitHook } from '../../plugins/rate-limit.js';
import { MESSAGE_ID } from '../../services/threads.js';

/**
 * Tracked threads — SPEC §6. Auth: API token (guard in ./index.ts). The logic is in src/services/threads.ts.
 *
 * A thread is a whole conversation. The user flags one message (first or any reply); the server
 * backfills the conversation. The watcher (step 9) will add new messages as they arrive.
 * Matching: Message-ID / In-Reply-To / References, plus X-GM-THRID on Gmail. Never by subject.
 * Thread summary shape: { id, mailboxId, subject, participants, status: 'active' | 'paused',
 *                         unread, messageCount, lastActivityAt }
 */

const summary = z.object({
  id: z.string(),
  mailboxId: z.string(),
  subject: z.string(),
  participants: z.array(z.string()),
  status: z.enum(['active', 'paused']),
  unread: z.boolean(),
  messageCount: z.number(),
  lastActivityAt: z.string(),
});
const full = summary.extend({
  messages: z.array(
    z.object({
      messageId: z.string().nullable(),
      from: z.array(z.string()),
      to: z.array(z.string()),
      cc: z.array(z.string()),
      date: z.string().nullable(),
      subject: z.string(),
      text: z.string(),
      folder: z.string(),
    }),
  ),
});

const trackBody = z
  .object({ mailboxId: objectIdString, messageId: z.string().trim().regex(MESSAGE_ID, 'must look like <id@host>') })
  .strict();

const patchBody = z
  .object({ status: z.enum(['active', 'paused']), unread: z.literal(false) })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'send status, unread or both' });

const listQuery = z.object({
  mailboxId: objectIdString.optional(),
  updatedSince: z.iso.datetime({ offset: true }).optional(),
  unreadOnly: z.stringbool().default(false),
  status: z.enum(['active', 'paused']).optional(),
});

export const threadRoutes: FastifyPluginAsyncZod = async (app) => {
  const read = { config: { scope: 'threads:read' as const } };
  const write = { config: { scope: 'threads:write' as const } };

  /**
   * GET /threads — the user's tracked threads, most recent activity first (at most 500).  §6.5
   * Query: mailboxId?, updatedSince? (ISO date-time), unreadOnly? (bool), status?
   *   updatedSince: threads that were tracked, or got a message, after that moment.
   * 200: { items: ThreadSummary[] }
   * This is how clients find new activity while outside notifications are deferred (§7).
   */
  app.get('/threads', { ...read, schema: { querystring: listQuery, response: { 200: z.object({ items: z.array(summary) }) } } }, async (request) => {
    const { mailboxId, updatedSince, unreadOnly, status } = request.query;
    return {
      items: await app.threadService.list(apiTokenContext(request).user.id, {
        mailboxId: mailboxId ? toObjectId(mailboxId) : undefined,
        updatedSince: updatedSince ? new Date(updatedSince) : undefined,
        unreadOnly,
        status,
      }),
    };
  });

  /**
   * POST /threads — start tracking the conversation a message belongs to.  §6.2
   * Body: { mailboxId, messageId }   messageId = the RFC 5322 Message-ID header, e.g. "<abc@x>"
   * Backfills earlier messages AND replies (References / In-Reply-To search over INBOX + Sent, or \All
   * and X-GM-THRID on Gmail). Rate-limited per user. (Starting the watcher comes with step 9.)
   * 201: ThreadSummary. Already tracked → 200 with the existing thread, unchanged.
   * Errors: unknown mailbox or message → 404 (also a mailbox removed meanwhile); 422 / 502 as when reading mail. Nothing is stored then.
   */
  app.post(
    '/threads',
    {
      ...write,
      preHandler: rateLimitHook(
        app,
        'threads-track',
        app.config.rateLimit.authMax,
        app.config.rateLimit.window,
        (request) => request.user?.id.toHexString() ?? request.ip,
      ),
      schema: { body: trackBody, response: { 200: summary, 201: summary } },
    },
    async (request, reply) => {
      const { mailboxId, messageId } = request.body;
      const { thread, created } = await app.threadService.track(apiTokenContext(request).user.id, toObjectId(mailboxId), messageId);
      return reply.code(created ? 201 : 200).send(thread);
    },
  );

  /**
   * GET /threads/:id — the full conversation, oldest first.  §6.5
   * 200: ThreadSummary + { messages: [{ messageId, from, to, cc, date, subject, text, folder }] }
   * Message text is untrusted content (§8.1). Reading doesn't clear `unread` (PATCH does).
   */
  app.get('/threads/:id', { ...read, schema: { params: idParams, response: { 200: full } } }, async (request) =>
    app.threadService.get(apiTokenContext(request).user.id, toObjectId(request.params.id)),
  );

  /**
   * PATCH /threads/:id — pause/resume watching, or mark read.  §6.5
   * Body: { status?: 'active' | 'paused', unread?: false }   at least one
   * 200: ThreadSummary
   */
  app.patch('/threads/:id', { ...write, schema: { params: idParams, body: patchBody, response: { 200: summary } } }, async (request) =>
    app.threadService.update(apiTokenContext(request).user.id, toObjectId(request.params.id), request.body),
  );

  /**
   * DELETE /threads/:id — stop tracking and delete the stored copies. 204.  §6.5
   * Nothing changes at the provider.
   */
  app.delete('/threads/:id', { ...write, schema: { params: idParams } }, async (request, reply) => {
    await app.threadService.remove(apiTokenContext(request).user.id, toObjectId(request.params.id));
    return reply.code(204).send();
  });
};
