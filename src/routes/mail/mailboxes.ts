import type { FastifyPluginAsync } from 'fastify';
import { notImplemented } from '../../lib/not-implemented.js';

/**
 * Mailboxes — SPEC §2, §3. Auth: API token (guard in ./index.ts).
 */
export const mailboxRoutes: FastifyPluginAsync = async (app) => {
  /**
   * GET /mailboxes — the user's registered mailboxes.  §3
   * Scope: mail:read
   * 200: [{ id, provider, address, label, createdAt, watching: boolean }]   never credentials
   */
  app.get('/mailboxes', { config: { scope: 'mail:read' } }, notImplemented('§3'));

  /**
   * POST /mailboxes — register a mailbox.  §2, §3
   * Scope: mailboxes:write   (not in the LLM preset)
   * Body: { provider: 'gmail' | 'aruba', address, appPassword, label? }
   * Tests the IMAP and SMTP logins before saving; appPassword is encrypted with AES-256-GCM
   * (CREDENTIALS_KEY) and never returned or logged.
   * 201: { id, provider, address, label, createdAt }
   * Errors: login failed → 422 (provider's reason, no credentials); address already registered by this user → 409.
   */
  app.post('/mailboxes', { config: { scope: 'mailboxes:write' } }, notImplemented('§3'));

  /**
   * DELETE /mailboxes/:id — remove a mailbox.  §3
   * Scope: mailboxes:write
   * Stops its watcher, deletes its credentials, drafts and tracked threads. 204.
   */
  app.delete('/mailboxes/:id', { config: { scope: 'mailboxes:write' } }, notImplemented('§3'));
};
