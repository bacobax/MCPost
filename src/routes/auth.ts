import type { FastifyPluginAsync } from 'fastify';
import { notImplemented } from '../lib/not-implemented.js';
import { rateLimitHook } from '../plugins/rate-limit.js';

/**
 * Auth routes — prefix /auth — SPEC §1.2, §1.3.
 *
 * Auth: public (no credential), but rate-limited (SPEC §9).
 * Errors never reveal whether a username exists: bad username and bad password both → 401.
 */
export const authRoutes: FastifyPluginAsync = async (app) => {
  const { authMax, window } = app.config.rateLimit;
  app.addHook('onRequest', rateLimitHook(app, 'auth', authMax, window));

  /**
   * POST /auth/register — create an account with an invite code.  §1.2
   * Body: { inviteCode, username, password }
   *   username: 3–32 chars [a-z0-9._-], unique; password: min 12 chars, stored as argon2id.
   * Consumes the invite atomically (one invite → one account).
   * 201: { id, username, createdAt }
   * Errors: invalid/used/expired invite → 400; username taken → 409.
   */
  app.post('/register', notImplemented('§1.2'));

  /**
   * POST /auth/login — exchange username + password for session tokens.  §1.3
   * Body: { username, password }
   * 200:  { accessToken, refreshToken, expiresIn }
   *   accessToken: JWT, 15 min. refreshToken: opaque, 30 days, stored as SHA-256 hash, starts a new token family.
   * Disabled user → 403.
   */
  app.post('/login', notImplemented('§1.3'));

  /**
   * POST /auth/refresh — rotate the refresh token.  §1.3
   * Body: { refreshToken }
   * 200:  { accessToken, refreshToken, expiresIn }   the presented refresh token stops working
   * Reuse of an already-rotated refresh token → revoke every session of that user → 401.
   */
  app.post('/refresh', notImplemented('§1.3'));

  /**
   * POST /auth/logout — end this session.  §1.3
   * Body: { refreshToken }
   * Revokes the refresh token's family. 204 (also when it was already invalid).
   */
  app.post('/logout', notImplemented('§1.3'));
};
