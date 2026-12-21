import type { FastifyPluginAsync } from 'fastify';
import { requireSession } from '../auth/guards.js';
import { notImplemented } from '../lib/not-implemented.js';

/**
 * Account routes — prefix /me — SPEC §1.3, §1.4.
 *
 * Auth: session access token only (from /auth/login).
 * API tokens are refused here, so an API token (and an LLM holding one) can never
 * create, rotate or revoke API tokens.
 */
export const meRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireSession);

  /**
   * GET /me — the logged-in user's profile.  §1.3
   * 200: { id, username, createdAt }
   */
  app.get('/', notImplemented('§1.3'));

  /**
   * POST /me/password — change password.  §1.3
   * Body: { currentPassword, newPassword }
   * Revokes every other session of the user. 204. Wrong current password → 401.
   */
  app.post('/password', notImplemented('§1.3'));

  /**
   * GET /me/api-tokens — list the user's API tokens (never their values).  §1.4
   * 200: [{ id, name, scopes, prefix, createdAt, lastUsedAt, expiresAt, revokedAt }]
   */
  app.get('/api-tokens', notImplemented('§1.4'));

  /**
   * POST /me/api-tokens — create an API token.  §1.4
   * Body: { name, scopes?: Scope[], preset?: 'llm' | 'full', expiresAt?: ISO date }
   *   exactly one of `scopes` / `preset`; 'llm' = mail:read, drafts:write, threads:read, threads:write.
   * 201: { id, name, scopes, expiresAt, token }   `token` = "mcp_…", shown once, stored as SHA-256 hash
   */
  app.post('/api-tokens', notImplemented('§1.4'));

  /**
   * POST /me/api-tokens/:id/rotate — replace the token value; the old value stops working at once.  §1.4
   * 200: { id, token }   shown once
   */
  app.post('/api-tokens/:id/rotate', notImplemented('§1.4'));

  /**
   * DELETE /me/api-tokens/:id — revoke an API token.  §1.4
   * 204. Someone else's token → 404.
   */
  app.delete('/api-tokens/:id', notImplemented('§1.4'));
};
