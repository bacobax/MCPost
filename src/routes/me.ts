import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sessionContext } from '../auth/context.js';
import { requireSession } from '../auth/guards.js';
import { LLM_PRESET, SCOPES, type Scope } from '../auth/scopes.js';
import { AppError } from '../lib/errors.js';
import { idParams, toObjectId } from '../lib/ids.js';
import { draftRev } from '../lib/mail-input.js';
import { rateLimitHook } from '../plugins/rate-limit.js';
import { createApiToken, listApiTokens, revokeApiToken, rotateApiToken } from '../repositories/api-tokens.js';

/**
 * Account routes — prefix /me — SPEC §1.3, §1.4.
 *
 * Auth: session access token only (from /auth/login). The admin token gets 403 and API tokens
 * get 401, so an API token (and an LLM holding one) can never create, rotate or revoke API tokens,
 * or send mail.
 * The guard also rejects tokens whose user is disabled or whose session was revoked.
 */

const newPassword = z.string().min(12, 'must be at least 12 characters').max(256);

const apiTokenView = z.object({
  id: z.string(),
  name: z.string(),
  scopes: z.array(z.enum(SCOPES)),
  prefix: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});

const createTokenBody = z
  .object({
    name: z.string().trim().min(1).max(64),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    preset: z.enum(['llm', 'full']).optional(),
    expiresAt: z.iso
      .datetime({ offset: true })
      .refine((v) => new Date(v).getTime() > Date.now(), 'must be in the future')
      .optional(),
  })
  .strict()
  .refine((b) => (b.scopes === undefined) !== (b.preset === undefined), {
    message: 'give exactly one of scopes or preset',
    path: ['scopes'],
  });

function scopesFor(body: { scopes?: Scope[] | undefined; preset?: 'llm' | 'full' | undefined }): readonly Scope[] {
  if (body.scopes) return body.scopes;
  return body.preset === 'llm' ? LLM_PRESET : SCOPES;
}

export const meRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', requireSession);

  /**
   * GET /me — the logged-in user's profile.  §1.3
   * 200: { id, username, createdAt }
   */
  app.get(
    '/',
    { schema: { response: { 200: z.object({ id: z.string(), username: z.string(), createdAt: z.string() }) } } },
    async (request) => {
      const { user } = sessionContext(request);
      return { id: user.id.toHexString(), username: user.username, createdAt: user.createdAt.toISOString() };
    },
  );

  /**
   * POST /me/password — change password.  §1.3
   * Body: { currentPassword, newPassword }   newPassword: 12–256 chars, stored as argon2id
   * Revokes every OTHER session of the user (other logins and their refresh tokens); the session
   * making the request stays valid. API tokens are not touched. 204.
   * Wrong current password → 401 invalid_credentials. Rate-limited like /auth/*, because a stolen
   * access token could otherwise be used to guess the current password.
   */
  app.post(
    '/password',
    {
      preHandler: rateLimitHook(app, 'me-password', app.config.rateLimit.authMax, app.config.rateLimit.window),
      schema: {
        body: z.object({ currentPassword: z.string().min(1).max(256), newPassword }).strict(),
      },
    },
    async (request, reply) => {
      const { user, familyId } = sessionContext(request);
      await app.authService.changePassword({ userId: user.id, familyId, ...request.body });
      return reply.code(204).send();
    },
  );

  /**
   * GET /me/api-tokens — list the user's API tokens (never their values), oldest first.  §1.4
   * Revoked and expired tokens are included; their dates tell them apart.
   * 200: { items: [{ id, name, scopes, prefix, createdAt, lastUsedAt, expiresAt, revokedAt }] }
   *   prefix: the first characters of the token ("mcp_Ab3x"), to tell tokens apart.
   */
  app.get(
    '/api-tokens',
    { schema: { response: { 200: z.object({ items: z.array(apiTokenView) }) } } },
    async (request) => {
      const { user } = sessionContext(request);
      return { items: await listApiTokens(app.mongo.db, user.id) };
    },
  );

  /**
   * POST /me/api-tokens — create an API token.  §1.4
   * Body: { name, scopes?: Scope[], preset?: 'llm' | 'full', expiresAt?: ISO date }
   *   name: 1–64 chars. Exactly one of `scopes` / `preset`.
   *   'llm' = mail:read, drafts:write, threads:read, threads:write, contacts:read, contacts:write; 'full' = every scope.
   *   expiresAt: optional, must be in the future; no expiry when omitted.
   * 201: { id, name, scopes, expiresAt, token }   `token` = "mcp_…", shown once, stored as SHA-256 hash
   */
  app.post(
    '/api-tokens',
    {
      schema: {
        body: createTokenBody,
        response: {
          201: z.object({
            id: z.string(),
            name: z.string(),
            scopes: z.array(z.enum(SCOPES)),
            expiresAt: z.string().nullable(),
            token: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { user } = sessionContext(request);
      const { name, expiresAt } = request.body;
      const { view, token } = await createApiToken(app.mongo.db, user.id, {
        name,
        scopes: scopesFor(request.body),
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      });
      return reply.code(201).send({ id: view.id, name: view.name, scopes: view.scopes, expiresAt: view.expiresAt, token });
    },
  );

  /**
   * POST /me/api-tokens/:id/rotate — replace the token value; the old value stops working at once.  §1.4
   * Name, scopes and expiry stay; lastUsedAt resets.
   * 200: { id, token }   shown once
   * Unknown, someone else's, revoked or expired token → 404 (a revoked token is never brought back).
   */
  app.post(
    '/api-tokens/:id/rotate',
    { schema: { params: idParams, response: { 200: z.object({ id: z.string(), token: z.string() }) } } },
    async (request) => {
      const { user } = sessionContext(request);
      const rotated = await rotateApiToken(app.mongo.db, user.id, toObjectId(request.params.id));
      if (!rotated) throw new AppError(404, 'not_found', 'API token not found');
      return rotated;
    },
  );

  /**
   * DELETE /me/api-tokens/:id — revoke an API token.  §1.4
   * 204, also when it was already revoked. Someone else's or unknown token → 404.
   */
  app.delete('/api-tokens/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { user } = sessionContext(request);
    const found = await revokeApiToken(app.mongo.db, user.id, toObjectId(request.params.id));
    if (!found) throw new AppError(404, 'not_found', 'API token not found');
    return reply.code(204).send();
  });

  /**
   * POST /me/drafts/:id/send — send a draft over SMTP.  §5
   * The only way to send: it needs the user's login, so it is the user's approval. Never an API
   * token, never an MCP tool. Rate-limited per user.
   * Body: { rev }   the revision the user read; a draft changed since → 409 draft_changed.
   * After sending: append to \Sent unless the provider does it itself (Gmail does);
   * remove the provider draft copy; status → 'sent'.
   * 200: { id, status: 'sent', messageId }
   * Another user's draft → 404. Already sent or being sent → 409 draft_not_sendable. The provider
   * refusing the recipients → 422 send_rejected, refusing the login → 422 mailbox_login_failed,
   * unreachable → 502. In all these nothing was sent and the draft stays a draft. (A timeout can
   * leave it unknown whether the provider took the message: check Sent before retrying.)
   */
  app.post(
    '/drafts/:id/send',
    {
      preHandler: rateLimitHook(
        app,
        'drafts-send',
        app.config.rateLimit.authMax,
        app.config.rateLimit.window,
        (request) => request.user?.id.toHexString() ?? request.ip,
      ),
      schema: {
        params: idParams,
        body: z.object({ rev: draftRev }).strict(),
        response: { 200: z.object({ id: z.string(), status: z.literal('sent'), messageId: z.string() }) },
      },
    },
    async (request) =>
      app.draftService.send(sessionContext(request).user.id, toObjectId(request.params.id), request.body.rev),
  );
};
