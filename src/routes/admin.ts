import type { FastifyPluginAsync } from 'fastify';
import { requireAdminToken } from '../auth/guards.js';
import { notImplemented } from '../lib/not-implemented.js';

/**
 * Admin routes — prefix /admin — SPEC §1.1, §1.2.
 *
 * Auth: the admin token ("god token") and nothing else.
 *  - Never exposed as MCP tools; never reachable with an API token or a session token.
 *  - Not registered at all when ADMIN_ROUTES_ENABLED=false.
 *  - Rate-limited (SPEC §9).
 */
export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireAdminToken);

  /**
   * POST /admin/invites — create a single-use invite code.  §1.2
   * Body: { expiresInHours?: number }        default 48, max 720
   * 201:  { id, code, expiresAt }           `code` is shown once; only its hash is stored
   */
  app.post('/invites', notImplemented('§1.2'));

  /**
   * GET /admin/invites — list invites (never the codes).  §1.2
   * 200: [{ id, createdAt, expiresAt, usedAt, usedBy, status: 'open' | 'used' | 'expired' | 'revoked' }]
   */
  app.get('/invites', notImplemented('§1.2'));

  /**
   * DELETE /admin/invites/:id — revoke an unused invite.  §1.2
   * 204. Already used → 409.
   */
  app.delete('/invites/:id', notImplemented('§1.2'));

  /**
   * GET /admin/users — list users.  §1.2
   * 200: [{ id, username, disabled, createdAt }]   no password hashes, no tokens
   */
  app.get('/users', notImplemented('§1.2'));

  /**
   * PATCH /admin/users/:id — enable or disable a user.  §1.2
   * Body: { disabled: boolean }
   * Disabling revokes all of the user's sessions and API tokens and stops their mailbox watchers.
   * 200: { id, username, disabled }
   */
  app.patch('/users/:id', notImplemented('§1.2'));
};
