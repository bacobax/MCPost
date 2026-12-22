import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { clearedRefreshCookie, readRefreshCookie, refreshCookie } from '../lib/session-cookie.js';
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
  /** Left out in cookie mode. */
  refreshToken: z.string().optional(),
  expiresIn: z.number(),
});

/** Either the token itself (API clients) or `cookie: true` (the web app, whose token is in a cookie). */
const refreshBody = z.union([
  z.object({ refreshToken: z.string().min(1).max(256) }).strict(),
  z.object({ cookie: z.literal(true) }).strict(),
]);

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const { authMax, window } = app.config.rateLimit;
  app.addHook('onRequest', rateLimitHook(app, 'auth', authMax, window));
  const cookieMaxAge = app.config.auth.refreshTokenTtlDays * 24 * 60 * 60;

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
   * Body: { username, password, cookie? }
   * 200:  { accessToken, refreshToken, expiresIn }
   *   With cookie: true the refresh token goes in an HttpOnly cookie and is left out of the body.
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
            cookie: z.boolean().optional(),
          })
          .strict(),
        response: { 200: sessionTokens },
      },
    },
    async (request, reply) => {
      const { cookie, ...credentials } = request.body;
      const tokens = await app.authService.login(credentials);
      if (!cookie) return tokens;
      const { refreshToken, ...rest } = tokens;
      void reply.header('set-cookie', refreshCookie(refreshToken, cookieMaxAge));
      return rest;
    },
  );

  /**
   * POST /auth/refresh — rotate the refresh token.  §1.3
   * Body: { refreshToken }, or { cookie: true } to use the cookie set at login
   * 200:  { accessToken, refreshToken, expiresIn }   the presented refresh token stops working
   *   In cookie mode the new refresh token replaces the cookie and is left out of the body.
   * Errors → 401 invalid_refresh_token:
   *   - unknown, expired or revoked token, or the user is disabled;
   *   - a token that was already rotated: treated as theft, so EVERY session of that user is revoked.
   *     (Two simultaneous refreshes with one token count as reuse too.)
   */
  app.post(
    '/refresh',
    { schema: { body: refreshBody, response: { 200: sessionTokens } } },
    async (request, reply) => {
      if ('refreshToken' in request.body) return app.authService.refresh(request.body.refreshToken);
      const current = readRefreshCookie(request.headers.cookie);
      if (!current) throw new AppError(401, 'invalid_refresh_token', 'Refresh token is invalid or expired');
      const { refreshToken, ...rest } = await app.authService.refresh(current);
      void reply.header('set-cookie', refreshCookie(refreshToken, cookieMaxAge));
      return rest;
    },
  );

  /**
   * POST /auth/logout — end this session.  §1.3
   * Body: { refreshToken }, or { cookie: true } (which also clears the cookie)
   * Revokes the refresh token's whole family. 204, also when the token was already invalid.
   * The access token stays valid until it expires (max 15 min); from step 3, /me rejects
   * access tokens whose session family was revoked.
   */
  app.post('/logout', { schema: { body: refreshBody } }, async (request, reply) => {
    if ('refreshToken' in request.body) {
      await app.authService.logout(request.body.refreshToken);
    } else {
      const current = readRefreshCookie(request.headers.cookie);
      if (current) await app.authService.logout(current);
      void reply.header('set-cookie', clearedRefreshCookie());
    }
    return reply.code(204).send();
  });
};
