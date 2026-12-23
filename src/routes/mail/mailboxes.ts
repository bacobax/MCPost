import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { idParams, toObjectId } from '../../lib/ids.js';
import { rateLimitHook } from '../../plugins/rate-limit.js';
import { PROVIDER_IDS } from '../../providers/index.js';
import { apiTokenContext } from '../../auth/context.js';

/**
 * Mailboxes — SPEC §2, §3. Auth: API token (guard in ./index.ts).
 * The logic is in src/services/mailboxes.ts; these handlers validate and call it.
 */

const mailboxView = z.object({
  id: z.string(),
  provider: z.enum(PROVIDER_IDS),
  address: z.string(),
  label: z.string().nullable(),
  createdAt: z.string(),
  watching: z.boolean(),
});

export const mailboxRoutes: FastifyPluginAsyncZod = async (app) => {
  /**
   * GET /mailboxes — the user's registered mailboxes, oldest first.  §3
   * Scope: mail:read
   * 200: { items: [{ id, provider, address, label, createdAt, watching }] }   never credentials
   *   watching: true while the watcher follows the mailbox; see SPEC §6.4.
   */
  app.get(
    '/mailboxes',
    {
      config: { scope: 'mail:read' },
      schema: { response: { 200: z.object({ items: z.array(mailboxView) }) } },
    },
    async (request) => {
      const { user } = apiTokenContext(request);
      const items = await app.mailboxService.list(user.id);
      return { items: items.map((m) => ({ ...m, watching: app.watcher.isWatching(m.id) })) };
    },
  );

  /**
   * POST /mailboxes — register a mailbox.  §2, §3
   * Scope: mailboxes:write   (not in the LLM preset)
   * Body: { provider: 'gmail' | 'aruba' | 'icloud', address, appPassword, label? }
   *   address: an email address, trimmed and lowercased. Any domain: Google Workspace and Aruba
   *            hosting use their own. Used as the IMAP and SMTP user name, except that iCloud's IMAP
   *            takes the part before the @ of an @icloud.com, @me.com or @mac.com address.
   *   appPassword: 1–256 chars. Gmail: an app password (spaces are ignored). Aruba: the mailbox password.
   *            iCloud: an app-specific password (spaces are ignored, hyphens are part of it).
   *   label: optional, 1–64 chars.
   *   The server connects to the provider's own IMAP and SMTP hosts (SPEC §2); the request can't name one.
   * Tests the IMAP and SMTP logins BEFORE saving; appPassword is then encrypted with AES-256-GCM
   * (CREDENTIALS_KEY) and never returned or logged. A failed login stores nothing.
   * Rate-limited per user (same limit as /auth/*), because it makes the server try passwords at the provider.
   * 201: { id, provider, address, label, createdAt, watching }
   * Errors:
   *   address already registered by this user → 409 mailbox_exists (checked before any login);
   *   provider refused the IMAP or SMTP login → 422 mailbox_login_failed { protocol, reason? };
   *   provider unreachable or timed out → 502 mail_server_unreachable { protocol, reason? }.
   *   Messages are fixed text: the provider's own wording is never passed on.
   */
  app.post(
    '/mailboxes',
    {
      config: { scope: 'mailboxes:write' },
      preHandler: rateLimitHook(
        app,
        'mailboxes-register',
        app.config.rateLimit.authMax,
        app.config.rateLimit.window,
        (request) => request.user?.id.toHexString() ?? request.ip,
      ),
      schema: {
        body: z
          .object({
            provider: z.enum(PROVIDER_IDS),
            address: z.string().trim().toLowerCase().pipe(z.email().max(254)),
            appPassword: z.string().min(1).max(256),
            label: z.string().trim().min(1).max(64).nullish(),
          })
          .strict(),
        response: { 201: mailboxView },
      },
    },
    async (request, reply) => {
      const { user } = apiTokenContext(request);
      const { provider, address, appPassword, label } = request.body;
      const mailbox = await app.mailboxService.register({
        userId: user.id,
        provider,
        address,
        appPassword,
        label: label ?? null,
      });
      return reply.code(201).send(mailbox);
    },
  );

  /**
   * DELETE /mailboxes/:id — remove a mailbox.  §3
   * Scope: mailboxes:write
   * Deletes the mailbox and its stored credentials. 204. Someone else's or unknown mailbox → 404.
   * Also deletes its drafts and tracked threads, and stops its watcher.
   */
  app.delete(
    '/mailboxes/:id',
    { config: { scope: 'mailboxes:write' }, schema: { params: idParams } },
    async (request, reply) => {
      const { user } = apiTokenContext(request);
      const id = toObjectId(request.params.id);
      if (!(await app.mailboxService.remove(user.id, id))) {
        throw new AppError(404, 'not_found', 'Mailbox not found');
      }
      await app.watcher.sync(user.id, id);
      return reply.code(204).send();
    },
  );
};
