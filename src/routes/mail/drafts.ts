import type { FastifyPluginAsync } from 'fastify';
import { notImplemented } from '../../lib/not-implemented.js';

/**
 * Drafts — SPEC §5. Auth: API token (guard in ./index.ts).
 *
 * LLMs can only draft: sending exists on REST only, needs `mail:send`, and is never an MCP tool.
 * Draft shape: { id, mailboxId, to, cc, bcc, subject, text, inReplyTo, references, savedToProvider,
 *                status: 'draft' | 'sent', updatedAt, rendered }
 *   `rendered` = the draft as ready-to-copy text (headers + body).
 */
export const draftRoutes: FastifyPluginAsync = async (app) => {
  const write = { config: { scope: 'drafts:write' as const } };

  /**
   * POST /mailboxes/:id/drafts — write a draft from this mailbox.  §5
   * Body: { to[], cc?[], bcc?[], subject, text, replyTo?: { messageId }, saveToProvider?: boolean }
   *  - Always stored in MCPost and returned with `rendered`.
   *  - saveToProvider=true → IMAP APPEND to the \Drafts special-use folder with the \Draft flag.
   *  - replyTo → sets In-Reply-To and References from the original message.
   * 201: Draft
   */
  app.post('/mailboxes/:id/drafts', write, notImplemented('§5'));

  /**
   * GET /drafts — the user's drafts, newest first.  §5
   * Query: mailboxId?, status? ('draft' | 'sent')
   * 200: { items: Draft[] }
   */
  app.get('/drafts', write, notImplemented('§5'));

  /**
   * GET /drafts/:id — one draft.  §5
   * 200: Draft
   */
  app.get('/drafts/:id', write, notImplemented('§5'));

  /**
   * PATCH /drafts/:id — edit a draft.  §5
   * Body: any of { to, cc, bcc, subject, text }
   * If saved to the provider, the old copy in \Drafts is replaced (APPEND new, delete old UID).
   * Sent drafts can't be edited → 409.
   * 200: Draft
   */
  app.patch('/drafts/:id', write, notImplemented('§5'));

  /**
   * DELETE /drafts/:id — delete a draft (and its copy in the provider's \Drafts). 204.  §5
   */
  app.delete('/drafts/:id', write, notImplemented('§5'));

  /**
   * POST /drafts/:id/send — send over SMTP.  §5
   * Scope: mail:send   REST ONLY — never registered as an MCP tool.
   * After sending: append to \Sent unless the provider does it itself (Gmail does);
   * remove the provider draft copy; status → 'sent'.
   * 200: { id, status: 'sent', messageId }
   */
  app.post(
    '/drafts/:id/send',
    { config: { scope: 'mail:send', restOnly: true } },
    notImplemented('§5'),
  );
};
