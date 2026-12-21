import type { FastifyPluginAsync } from 'fastify';
import { notImplemented } from '../../lib/not-implemented.js';

/**
 * Tracked threads — SPEC §6. Auth: API token (guard in ./index.ts).
 *
 * A thread is a whole conversation. The user flags one message (first or any reply); the server
 * backfills the conversation and the watcher (IMAP IDLE + polling) adds new messages as they arrive.
 * Matching: Message-ID / In-Reply-To / References, plus X-GM-THRID on Gmail. Never by subject.
 * Thread summary shape: { id, mailboxId, subject, participants, status: 'active' | 'paused',
 *                         unread, messageCount, lastActivityAt }
 */
export const threadRoutes: FastifyPluginAsync = async (app) => {
  const read = { config: { scope: 'threads:read' as const } };
  const write = { config: { scope: 'threads:write' as const } };

  /**
   * GET /threads — the user's tracked threads, most recent activity first.  §6.5
   * Query: mailboxId?, updatedSince? (ISO date), unreadOnly? (bool), status?
   * 200: { items: ThreadSummary[] }
   * This is how clients find new activity while outside notifications are deferred (§7).
   */
  app.get('/threads', read, notImplemented('§6.5'));

  /**
   * POST /threads — start tracking the conversation a message belongs to.  §6.2
   * Body: { mailboxId, messageId }   messageId = the RFC 5322 Message-ID header, e.g. "<abc@x>"
   * Backfills earlier messages (References / In-Reply-To search over INBOX + Sent, or \All and
   * X-GM-THRID on Gmail) and starts the mailbox watcher if it isn't running.
   * 201: ThreadSummary. Already tracked → 200 with the existing thread.
   */
  app.post('/threads', write, notImplemented('§6.2'));

  /**
   * GET /threads/:id — the full conversation, oldest first.  §6.5
   * 200: ThreadSummary + { messages: [{ messageId, from, to, cc, date, subject, text, folder }] }
   * Message text is untrusted content (§8.1).
   */
  app.get('/threads/:id', read, notImplemented('§6.5'));

  /**
   * PATCH /threads/:id — pause/resume watching, or mark read.  §6.5
   * Body: { status?: 'active' | 'paused', unread?: false }
   * 200: ThreadSummary
   */
  app.patch('/threads/:id', write, notImplemented('§6.5'));

  /**
   * DELETE /threads/:id — stop tracking. 204.  §6.5
   * Stops the mailbox watcher when no active thread is left on that mailbox.
   */
  app.delete('/threads/:id', write, notImplemented('§6.5'));
};
