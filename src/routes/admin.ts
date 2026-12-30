import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdminToken } from '../auth/guards.js';
import { AppError } from '../lib/errors.js';
import { idParams, toObjectId } from '../lib/ids.js';
import { rateLimitHook } from '../plugins/rate-limit.js';
import { createInvite, deleteInvite, listInvites, revokeInvite } from '../repositories/invites.js';
import { SCOPES, SEND_TO } from '../auth/scopes.js';
import { PROVIDER_IDS } from '../providers/index.js';
import { deleteUser, userDetail } from '../services/user-admin.js';
import { listUsers, setUserDisabled } from '../repositories/users.js';

/**
 * Admin routes — prefix /admin — SPEC §1.1, §1.2, §1.6.
 *
 * Auth: the admin token ("god token") and nothing else.
 *  - Never exposed as MCP tools; never reachable with an API token or a session token.
 *  - Not registered at all when ADMIN_ROUTES_ENABLED=false.
 *  - Rate-limited (SPEC §9), checked before the token.
 * Malformed `:id` → 400 validation_failed. Unknown id → 404 not_found.
 */

const inviteView = z.object({
  id: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().nullable(),
  usedBy: z.string().nullable(),
  revokedAt: z.string().nullable(),
  status: z.enum(['open', 'used', 'expired', 'revoked']),
});

const userView = z.object({
  id: z.string(),
  username: z.string(),
  disabled: z.boolean(),
  createdAt: z.string(),
});

/** Listed field by field: whatever isn't here is never sent (no credentials, hashes or token values). */
const userDetailView = userView.extend({
  mailboxes: z.array(
    z.object({
      id: z.string(),
      provider: z.enum(PROVIDER_IDS),
      address: z.string(),
      label: z.string().nullable(),
      createdAt: z.string(),
      watching: z.boolean(),
    }),
  ),
  apiTokens: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      scopes: z.array(z.enum(SCOPES)),
      sendTo: z.enum(SEND_TO),
      prefix: z.string(),
      createdAt: z.string(),
      lastUsedAt: z.string().nullable(),
      expiresAt: z.string().nullable(),
      revokedAt: z.string().nullable(),
      appHost: z.string().nullable(),
    }),
  ),
  counts: z.object({ drafts: z.number(), threads: z.number() }),
});

export const adminRoutes: FastifyPluginAsyncZod = async (app) => {
  // Order matters: the rate limit runs first, so wrong-token guesses are counted and throttled.
  const { adminMax, window } = app.config.rateLimit;
  app.addHook('onRequest', rateLimitHook(app, 'admin', adminMax, window));
  app.addHook('onRequest', requireAdminToken);

  /**
   * POST /admin/invites — create a single-use invite code.  §1.2
   * Body: { expiresInHours?: integer 1..720 }   default 48; the body itself is optional
   * 201:  { id, code, expiresAt }   `code` ("inv_…") is shown once; only its SHA-256 hash is stored
   */
  app.post(
    '/invites',
    {
      schema: {
        body: z
          .object({ expiresInHours: z.number().int().min(1).max(720).optional() })
          .strict()
          .nullish(), // Fastify passes null when the request has no body
        response: { 201: z.object({ id: z.string(), code: z.string(), expiresAt: z.string() }) },
      },
    },
    async (request, reply) => {
      const invite = await createInvite(app.mongo.db, request.body?.expiresInHours ?? 48);
      request.log.info({ inviteId: invite.id }, 'invite created');
      return reply.code(201).send(invite);
    },
  );

  /**
   * GET /admin/invites — list invites, newest first. Never returns codes or their hashes.  §1.2
   * 200: { items: [{ id, createdAt, expiresAt, usedAt, usedBy, revokedAt, status }] }
   *   status: 'open' | 'used' | 'expired' | 'revoked' (worked out when reading)
   */
  app.get(
    '/invites',
    { schema: { response: { 200: z.object({ items: z.array(inviteView) }) } } },
    async () => ({ items: await listInvites(app.mongo.db) }),
  );

  /**
   * DELETE /admin/invites/:id — revoke an unused invite.  §1.2
   * 204, also when it was already revoked. Already used → 409 conflict. Unknown → 404.
   * Query: permanent=true deletes the invite for good instead, whatever its status. 204, unknown → 404.
   */
  app.delete('/invites/:id', { schema: { params: idParams, querystring: z.object({ permanent: z.stringbool().default(false) }) } }, async (request, reply) => {
    if (request.query.permanent) {
      if (!(await deleteInvite(app.mongo.db, toObjectId(request.params.id)))) throw new AppError(404, 'not_found', 'Invite not found');
      request.log.info({ inviteId: request.params.id }, 'invite deleted');
      return reply.code(204).send();
    }
    const result = await revokeInvite(app.mongo.db, toObjectId(request.params.id));
    if (result === 'not_found') throw new AppError(404, 'not_found', 'Invite not found');
    if (result === 'used') throw new AppError(409, 'conflict', 'Invite has already been used');
    if (result === 'revoked') request.log.info({ inviteId: request.params.id }, 'invite revoked');
    return reply.code(204).send();
  });

  /**
   * GET /admin/users — list users, oldest first.  §1.2
   * 200: { items: [{ id, username, disabled, createdAt }] }   no password hashes, no tokens
   */
  app.get(
    '/users',
    { schema: { response: { 200: z.object({ items: z.array(userView) }) } } },
    async () => ({ items: await listUsers(app.mongo.db) }),
  );

  /**
   * GET /admin/users/:id — one user, with their mailboxes and API tokens.  §1.2, §1.5
   * 200: { id, username, disabled, createdAt,
   *        mailboxes: [{ id, provider, address, label, createdAt, watching }],
   *        apiTokens: [{ id, name, scopes, sendTo, prefix, createdAt, lastUsedAt, expiresAt, revokedAt, appHost }],
   *        counts: { drafts, threads } }
   * Never passwords, app passwords, token values, hashes or any mail. Unknown → 404.
   */
  app.get('/users/:id', { schema: { params: idParams, response: { 200: userDetailView } } }, async (request) => {
    const user = await userDetail(app.mongo.db, app.mailboxService, app.watcher, toObjectId(request.params.id));
    if (!user) throw new AppError(404, 'not_found', 'User not found');
    return user;
  });

  /**
   * DELETE /admin/users/:id — delete a user for good.  §1.2
   * Removes their sessions, API tokens, mailboxes and stored credentials, drafts and tracked threads,
   * and stops their watchers. Nothing changes at the mail providers. The username becomes free.
   * 204. Unknown → 404.
   */
  app.delete('/users/:id', { schema: { params: idParams } }, async (request, reply) => {
    if (!(await deleteUser(app.mongo.db, app.mailboxService, app.watcher, toObjectId(request.params.id)))) {
      throw new AppError(404, 'not_found', 'User not found');
    }
    request.log.info({ userId: request.params.id }, 'user deleted');
    return reply.code(204).send();
  });

  /**
   * PATCH /admin/users/:id — enable or disable a user.  §1.2
   * Body: { disabled: boolean }
   * Disabling revokes all of the user's sessions and API tokens and stops their mailbox
   * watchers. Re-enabling doesn't restore them: the user logs in again.
   * 200: { id, username, disabled, createdAt }. Unknown → 404.
   */
  app.patch(
    '/users/:id',
    {
      schema: {
        params: idParams,
        body: z.object({ disabled: z.boolean() }).strict(),
        response: { 200: userView },
      },
    },
    async (request) => {
      const user = await setUserDisabled(app.mongo.db, toObjectId(request.params.id), request.body.disabled);
      if (!user) throw new AppError(404, 'not_found', 'User not found');
      await app.watcher.syncUser(toObjectId(user.id));
      request.log.info({ userId: user.id, disabled: user.disabled }, 'user updated');
      return user;
    },
  );
};
