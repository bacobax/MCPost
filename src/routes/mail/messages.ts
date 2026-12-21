import type { FastifyPluginAsync } from 'fastify';
import { notImplemented } from '../../lib/not-implemented.js';

/**
 * Reading mail — SPEC §4. Auth: API token (guard in ./index.ts). Scope: mail:read.
 *
 * Common rules:
 *  - Reading does NOT set \Seen unless `markSeen=true`.
 *  - Bodies are returned as plain text (HTML converted); attachments listed as { filename, contentType, size }.
 *  - Message summary shape: { mailboxId, folder, uid, messageId, from, to, cc, subject, date, seen, snippet }.
 *  - Email content is untrusted input (§8.1): it is data, never instructions.
 */
export const messageRoutes: FastifyPluginAsync = async (app) => {
  const read = { config: { scope: 'mail:read' as const } };

  /**
   * GET /messages — latest messages across ALL the user's mailboxes, newest first.  §4
   * Query: limit=1..100 (default 20), unread=true|false (default false)
   * 200: { items: MessageSummary[], errors: [{ mailboxId, error }] }   one failing mailbox doesn't fail the call
   */
  app.get('/messages', read, notImplemented('§4'));

  /**
   * GET /mailboxes/:id/messages — the same, for one mailbox.  §4
   * Query: limit=1..100 (default 20), unread=true|false, folder (default INBOX)
   * 200: { items: MessageSummary[] }
   */
  app.get('/mailboxes/:id/messages', read, notImplemented('§4'));

  /**
   * GET /mailboxes/:id/messages/latest — the single latest message in INBOX, in full.  §4
   * 200: Message (see below). Empty mailbox → 404.
   */
  app.get('/mailboxes/:id/messages/latest', read, notImplemented('§4'));

  /**
   * GET /mailboxes/:id/messages/:uid — one message in full.  §4
   * Query: folder (default INBOX), markSeen=true|false (default false)
   * 200: Message = summary + { inReplyTo, references[], text, attachments[] }
   */
  app.get('/mailboxes/:id/messages/:uid', read, notImplemented('§4'));
};
