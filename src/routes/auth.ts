import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { rateLimitHook } from '../plugins/rate-limit.js';

/**
 * Auth routes — prefix /auth — SPEC §1.2, §1.3.
 *
 * Auth: public (no credential), but rate-limited (SPEC §9).
 * Errors never reveal whether a username exists: bad username and bad password both → 401.
 * The logic lives in src/services/auth.ts; these handlers only validate and call it.
 */

/** Usernames are trimmed and lowercased before checking, at register and at login alike. */
const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,32}$/, 'must be 3–32 characters: letters, digits, dot, underscore or hyphen');

/** A maximum length too, so nobody can make the server hash megabytes. */
const newPassword = z.string().min(12, 'must be at least 12 characters').max(256);

const sessionTokens = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
});

const refreshBody = z.object({ refreshToken: z.string().min(1).max(256) }).strict();

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const { authMax, window } = app.config.rateLimit;
  app.addHook('onRequest', rateLimitHook(app, 'auth', authMax, window));

  /**
   * POST /auth/register — create an account with an invite code.  §1.2
   * Body: { inviteCode, username, password }
   *   username: 3–32 chars [a-z0-9._-] after trimming and lowercasing, unique
   *   password: 12–256 chars, stored as argon2id
   * Uses the invite atomically (one invite → one account); if the username is taken the invite
   * stays usable.
   * 201: { id, username, createdAt }
   * Errors: invalid/used/revoked/expired invite → 400 invalid_invite; username taken → 409 username_taken.
   */
  app.post(
    '/register',
    {
      schema: {
        body: z
          .object({ inviteCode: z.string().min(1).max(256), username, password: newPassword })
          .strict(),
        response: { 201: z.object({ id: z.string(), username: z.string(), createdAt: z.string() }) },
      },
    },
    async (request, reply) => {
      const { id, username: name, createdAt } = await app.authService.register(request.body);
      return reply.code(201).send({ id, username: name, createdAt });
    },
  );

  /**
   * POST /auth/login — exchange username + password for session tokens.  §1.3
   * Body: { username, password }
   * 200:  { accessToken, refreshToken, expiresIn }
   *   accessToken: HS256 JWT (sub = user id, sid = session family), 15 min by default.
   *   refreshToken: "rt_…", opaque, 30 days, stored as a SHA-256 hash; starts a new token family.
   * Errors: unknown user or wrong password → 401 invalid_credentials (same timing either way);
   *         disabled user (right password) → 403 account_disabled.
   */
  app.post(
    '/login',
    {
      schema: {
        body: z
          .object({
            username: z.string().trim().toLowerCase().min(1).max(64),
            password: z.string().min(1).max(256),
          })
          .strict(),
        response: { 200: sessionTokens },
      },
    },
    async (request) => app.authService.login(request.body),
  );

  /**
   * POST /auth/refresh — rotate the refresh token.  §1.3
   * Body: { refreshToken }
   * 200:  { accessToken, refreshToken, expiresIn }   the presented refresh token stops working
   * Errors → 401 invalid_refresh_token:
   *   - unknown, expired or revoked token, or the user is disabled;
   *   - a token that was already rotated: treated as theft, so EVERY session of that user is revoked.
   *     (Two simultaneous refreshes with one token count as reuse too.)
   */
  app.post(
    '/refresh',
    { schema: { body: refreshBody, response: { 200: sessionTokens } } },
    async (request) => app.authService.refresh(request.body.refreshToken),
  );

  /**
   * POST /auth/logout — end this session.  §1.3
   * Body: { refreshToken }
   * Revokes the refresh token's whole family. 204, also when the token was already invalid.
   * The access token stays valid until it expires (max 15 min); from step 3, /me rejects
   * access tokens whose session family was revoked.
   */
  app.post('/logout', { schema: { body: refreshBody } }, async (request, reply) => {
    await app.authService.logout(request.body.refreshToken);
    return reply.code(204).send();
  });
};
