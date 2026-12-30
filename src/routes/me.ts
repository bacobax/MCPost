import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sessionContext } from '../auth/context.js';
import { requireSession } from '../auth/guards.js';
import { LLM_PRESET, SCOPES, SEND_TO, type Scope } from '../auth/scopes.js';
import { AppError } from '../lib/errors.js';
import { idParams, toObjectId } from '../lib/ids.js';
import { contactFields, draftRev } from '../lib/mail-input.js';
import { rateLimitHook } from '../plugins/rate-limit.js';
import { createApiToken, listApiTokens, revokeApiToken, rotateApiToken } from '../repositories/api-tokens.js';
import { countRecipients, deleteRecipient, insertRecipient, listRecipients, listSendLog } from '../repositories/sending.js';

/**
 * Account routes — prefix /me — SPEC §1.3, §1.4.
 *
 * Auth: session access token only (from /auth/login). The admin token gets 403 and API tokens
 * get 401, so an API token (and an LLM holding one) can never create, rotate or revoke API tokens,
 * or approve who a token may send to (§5.5).
 * The guard also rejects tokens whose user is disabled or whose session was revoked.
 */

const newPassword = z.string().min(12, 'must be at least 12 characters').max(256);

const apiTokenView = z.object({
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
});

const futureDate = z.iso
  .datetime({ offset: true })
  .refine((v) => new Date(v).getTime() > Date.now(), 'must be in the future');

const createTokenBody = z
  .object({
    name: z.string().trim().min(1).max(64),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    preset: z.enum(['llm', 'full']).optional(),
    sendTo: z.enum(SEND_TO).default('none'),
    expiresAt: futureDate.optional(),
  })
  .strict()
  .refine((b) => (b.scopes === undefined) !== (b.preset === undefined), {
    message: 'give exactly one of scopes or preset',
    path: ['scopes'],
  })
  .refine((b) => b.sendTo === 'none' || scopesFor(b).includes('drafts:write'), {
    message: 'a token that sends needs drafts:write',
    path: ['sendTo'],
  });

const param = z.string().max(4096);
/** The parameters of /oauth/authorize, as the browser received them. Names as in OAuth. */
const authorizationRequest = z
  .object({
    client_id: param,
    redirect_uri: param,
    response_type: param.optional(),
    code_challenge: param.optional(),
    code_challenge_method: param.optional(),
    state: param.optional(),
    resource: param.optional(),
  })
  .strict()
  .transform((r) => ({
    clientId: r.client_id,
    redirectUri: r.redirect_uri,
    responseType: r.response_type,
    codeChallenge: r.code_challenge,
    codeChallengeMethod: r.code_challenge_method,
    state: r.state,
    resource: r.resource,
  }));

const MAX_RECIPIENTS_APPROVED = 1000;
const recipient = z.object({ id: z.string(), email: z.string(), createdAt: z.string() });
const sendLogEntry = z.object({
  id: z.string(),
  tokenName: z.string(),
  draftId: z.string(),
  from: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
  subject: z.string(),
  attachments: z.array(z.string()),
  at: z.string(),
  outcome: z.enum(['sent', 'failed', 'unknown']),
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
   * 200: { items: [{ id, name, scopes, sendTo, prefix, createdAt, lastUsedAt, expiresAt, revokedAt, appHost }] }
   *   prefix: the first characters of the token ("mcp_Ab3x"), to tell tokens apart.
   *   appHost: for an app connected with OAuth (§1.8), the host that identifies it; otherwise null.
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
   * Body: { name, scopes?: Scope[], preset?: 'llm' | 'full', sendTo?, expiresAt?: ISO date }
   *   name: 1–64 chars. Exactly one of `scopes` / `preset`.
   *   'llm' = mail:read, drafts:write, threads:read, threads:write, contacts:read, contacts:write; 'full' = every scope.
   *   sendTo: 'none' (default), 'approved' or 'anyone': who it may send mail to (§5.5). No preset sets it, and
   *   sending needs drafts:write too, else 400. It can't be changed later.
   *   expiresAt: optional, must be in the future; no expiry when omitted.
   * 201: { id, name, scopes, sendTo, expiresAt, token }   `token` = "mcp_…", shown once, stored as SHA-256 hash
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
            sendTo: z.enum(SEND_TO),
            expiresAt: z.string().nullable(),
            token: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { user } = sessionContext(request);
      const { name, sendTo, expiresAt } = request.body;
      const { view, token } = await createApiToken(app.mongo.db, user.id, {
        name,
        scopes: scopesFor(request.body),
        sendTo,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      });
      return reply.code(201).send({ id: view.id, name: view.name, scopes: view.scopes, sendTo: view.sendTo, expiresAt: view.expiresAt, token });
    },
  );

  /**
   * POST /me/api-tokens/:id/rotate — replace the token value; the old value stops working at once.  §1.4
   * Name, scopes, sendTo and expiry stay; lastUsedAt resets.
   * 200: { id, token }   shown once
   * Unknown, someone else's, revoked or expired token → 404 (a revoked token is never brought back).
   * A connected app's token → 404 too: the app renews it itself (§1.8).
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

  const oauth = app.oauthService;
  if (oauth) {
    // Each call fetches a document from the web, so it counts per user.
    const limit = rateLimitHook(app, 'me-oauth', app.config.rateLimit.authMax, app.config.rateLimit.window, (request) => request.user?.id.toHexString() ?? request.ip);

    /**
     * POST /me/oauth/request — who is asking, for the consent screen.  §1.8
     * Body: the parameters of /oauth/authorize. Loads the app's own description; stores nothing.
     * 200: { client: { name, host }, redirectHost, loopback, denyTo }
     *   name: the app's own words, so never shown without host. loopback: a program on the user's computer.
     *   denyTo: where to send the browser if the user refuses.
     * 400: invalid_client, invalid_redirect_uri; or unsupported_response_type, invalid_request, invalid_target with
     *   `redirectTo`, the app's address with that error.
     */
    app.post(
      '/oauth/request',
      {
        preHandler: limit,
        schema: {
          body: authorizationRequest,
          response: {
            200: z.object({
              client: z.object({ name: z.string(), host: z.string() }),
              redirectHost: z.string(),
              loopback: z.boolean(),
              denyTo: z.string(),
            }),
          },
        },
      },
      async (request) => oauth.describe(request.body),
    );

    /**
     * POST /me/oauth/approve — the user allows the app.  §1.8
     * Session only, so no assistant can connect another or widen its own rights.
     * Body: { request, scopes, sendTo?, expiresAt? }   request: as above; the rest as for POST /me/api-tokens
     * 200: { redirectTo }   the app's address with a one-time code, good for a minute. Errors as above.
     */
    app.post(
      '/oauth/approve',
      {
        preHandler: limit,
        schema: {
          body: z
            .object({
              request: authorizationRequest,
              scopes: z.array(z.enum(SCOPES)).min(1),
              sendTo: z.enum(SEND_TO).default('none'),
              expiresAt: futureDate.optional(),
            })
            .strict()
            .refine((b) => b.sendTo === 'none' || b.scopes.includes('drafts:write'), { message: 'an app that sends needs drafts:write', path: ['sendTo'] }),
          response: { 200: z.object({ redirectTo: z.string() }) },
        },
      },
      async (request) => {
        const { user } = sessionContext(request);
        const { request: asked, scopes, sendTo, expiresAt } = request.body;
        return { redirectTo: await oauth.approve(user.id, asked, { scopes, sendTo, expiresAt: expiresAt ? new Date(expiresAt) : null }) };
      },
    );
  }

  /**
   * GET /me/recipients — the addresses that tokens with sendTo 'approved' may send to.  §5.5
   * 200: { items: [{ id, email, createdAt }] }   by address
   */
  app.get('/recipients', { schema: { response: { 200: z.object({ items: z.array(recipient) }) } } }, async (request) => ({
    items: await listRecipients(app.mongo.db, sessionContext(request).user.id),
  }));

  /**
   * POST /me/recipients — approve an address.  §5.5
   * Session only, so no assistant can approve who it writes to. Body: { email }
   * 201: { id, email, createdAt }   200 if it was already approved. At 1000 → 409 recipient_limit.
   */
  app.post(
    '/recipients',
    { schema: { body: z.object({ email: contactFields.email }).strict(), response: { 200: recipient, 201: recipient } } },
    async (request, reply) => {
      const { user } = sessionContext(request);
      if ((await countRecipients(app.mongo.db, user.id)) >= MAX_RECIPIENTS_APPROVED) {
        throw new AppError(409, 'recipient_limit', `You can approve at most ${MAX_RECIPIENTS_APPROVED} recipients: remove one first`);
      }
      const { recipient: approved, created } = await insertRecipient(app.mongo.db, user.id, request.body.email.toLowerCase(), new Date());
      return reply.code(created ? 201 : 200).send(approved);
    },
  );

  /** DELETE /me/recipients/:id — stop approving an address. 204. Unknown or someone else's → 404.  §5.5 */
  app.delete('/recipients/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { user } = sessionContext(request);
    if (!(await deleteRecipient(app.mongo.db, user.id, toObjectId(request.params.id)))) {
      throw new AppError(404, 'not_found', 'Recipient not found');
    }
    return reply.code(204).send();
  });

  /**
   * GET /me/send-log — what the user's tokens sent, newest first.  §5.5
   * Query: limit? (1–200, default 50). No token can read or change it.
   * 200: { items: [{ id, tokenName, draftId, from, to, cc, bcc, subject, attachments: names[], at,
   *                  outcome: 'sent' | 'failed' | 'unknown' }] }   unknown = it may have gone out
   */
  app.get(
    '/send-log',
    {
      schema: {
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
        response: { 200: z.object({ items: z.array(sendLogEntry) }) },
      },
    },
    async (request) => ({ items: await listSendLog(app.mongo.db, sessionContext(request).user.id, request.query.limit) }),
  );

  /**
   * POST /me/drafts/:id/send — send a draft over SMTP.  §5
   * It needs the user's login, so it is the user's approval: to anyone, without the limits of a token (§5.5).
   * Rate-limited per user.
   * Body: { rev }   the revision the user read; a draft changed since → 409 draft_changed.
   * After sending: append to \Sent unless the provider does it itself (Gmail does);
   * remove the provider draft copy; status → 'sent'.
   * 200: { id, status: 'sent', messageId }
   * Another user's draft → 404. Already sent or being sent → 409 draft_not_sendable. The provider
   * refusing the recipients → 422 send_rejected, refusing the login → 422 mailbox_login_failed,
   * unreachable → 502. In all these nothing was sent and the draft stays a draft. 502 send_unconfirmed: no answer
   * came back, so it may have been sent; the draft stays, with sendUncertain. Check Sent before retrying.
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
