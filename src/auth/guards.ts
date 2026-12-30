import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { bearerToken, matchesDigest, sha256 } from '../lib/tokens.js';
import { findUsableApiToken, isApiTokenUsable, touchApiToken } from '../repositories/api-tokens.js';
import { findActiveUser } from '../repositories/users.js';

/*
 * Auth guards, one per credential tier (SPEC §1).
 * Each route plugin registers exactly one of these as an `onRequest` hook inside its own
 * encapsulated scope, so a tier's credential can never leak into another tier's routes.
 * Rate limits, where a tier has one, are registered before the guard (see src/plugins/rate-limit.ts).
 *
 * A fourth, narrow credential opens one route: the secret of an upload link (§5.3).
 *
 * Status: all guards are real (admin: step 1, session: step 3, API token: step 4).
 */

/** SHA-256 of the configured admin token, computed once per config object. */
const adminDigests = new WeakMap<AppConfig, Buffer>();
function adminDigest(config: AppConfig): Buffer {
  let digest = adminDigests.get(config);
  if (!digest) {
    digest = sha256(config.adminToken);
    adminDigests.set(config, digest);
  }
  return digest;
}

function unauthorized(reply: FastifyReply, message: string): AppError {
  const { publicUrl } = reply.server.config;
  // Tells an app where it can log in (SPEC §1.8). Only on the route its token would work on.
  const discovery = publicUrl && reply.request.routeOptions.config.acceptsOAuth;
  const invalid = reply.request.headers.authorization ? ', error="invalid_token"' : '';
  void reply.header(
    'www-authenticate',
    discovery ? `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp"${invalid}` : 'Bearer',
  );
  return new AppError(401, 'unauthorized', message);
}

/**
 * Tier: admin — SPEC §1.1. Registered on /admin/* only.
 *  - Accepts only `Authorization: Bearer <ADMIN_TOKEN>`.
 *  - Compared in constant time (both sides hashed with SHA-256, then timingSafeEqual).
 *  - Missing header, other scheme, empty or wrong token → 401. The presented value is never
 *    logged or echoed.
 *  - Rate-limited before this guard runs, so wrong guesses are throttled.
 */
export async function requireAdminToken(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const presented = bearerToken(request.headers.authorization);
  if (!presented || !matchesDigest(presented, adminDigest(request.server.config))) {
    throw unauthorized(reply, 'Missing or invalid admin token');
  }
}

/**
 * Tier: session — SPEC §1.3. Registered on /me/* only.
 *  - Accepts only a session access token (HS256 JWT) in `Authorization: Bearer <jwt>`.
 *  - The admin token gets 403 (SPEC §1.1). API tokens (`mcp_…`) and anything else that is not a
 *    valid access token get 401: API tokens can never manage API tokens (SPEC §1.4), so an LLM
 *    cannot widen its own rights.
 *  - On every request the user is loaded and must be enabled, and the token's session family must
 *    still have a live refresh token (logout, password change and disabling revoke them). A JWT
 *    alone is therefore not enough.
 *  - Sets `request.user` and `request.session`. The presented value is never logged or echoed.
 */
export async function requireSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const presented = bearerToken(request.headers.authorization);
  if (!presented) throw unauthorized(reply, 'Missing or invalid session token');

  if (matchesDigest(presented, adminDigest(request.server.config))) {
    request.log.warn('admin token presented on a user route');
    throw new AppError(403, 'forbidden', 'The admin token is only accepted on /admin');
  }
  if (presented.startsWith('mcp_')) throw unauthorized(reply, 'API tokens are not accepted here: log in for a session token');

  const principal = await request.server.authService.verifyAccessToken(presented);
  if (!principal) throw unauthorized(reply, 'Missing or invalid session token');
  request.user = principal.user;
  request.session = { familyId: principal.familyId };
}

/**
 * Tier: API token — SPEC §1.4, §1.5. Registered on the mail routes and on /mcp.
 * Checks, in this order (the first failure answers):
 *  1. `Authorization: Bearer <value>` present, else 401.
 *  2. The value is the admin token → 403, with a warning in the log that doesn't contain it (SPEC §1.1).
 *  3. The value starts with `mcp_`, else 401: session JWTs and refresh tokens never work here.
 *  4. A token with this hash exists, is not revoked and not expired, else 401. The token of an app connected
 *     with OAuth is good for /mcp only (`config.acceptsOAuth`), else 401 (SPEC §1.8).
 *  5. Its user exists and is enabled, else 401 (disabling a user also revokes their tokens).
 *  6. The route's scope (`config.scope`, and `config.alsoScope` if set) is among the token's scopes, else 403. A route with no
 *     scope and no `perToolScopes` is refused (403), so a forgotten scope fails closed.
 *  7. On a route that sends mail (`config.sends`), the token may send at all, else 403 (SPEC §5.5).
 * Then it sets `request.user` and `request.token` and notes the use (`lastUsedAt`, at most once a minute).
 * Every query downstream filters by `request.user.id`; another user's resource → 404 (SPEC §1.5).
 */
export async function requireApiToken(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const presented = bearerToken(request.headers.authorization);
  if (!presented) throw unauthorized(reply, 'Missing or invalid API token');

  if (matchesDigest(presented, adminDigest(request.server.config))) {
    request.log.warn('admin token presented on a user route');
    throw new AppError(403, 'forbidden', 'The admin token is only accepted on /admin');
  }
  if (!presented.startsWith('mcp_')) throw unauthorized(reply, 'Missing or invalid API token');

  const { db } = request.server.mongo;
  const token = await findUsableApiToken(db, presented);
  const user = token ? await findActiveUser(db, token.userId) : null;
  if (!token || !user) throw unauthorized(reply, 'Missing or invalid API token');

  const { scope, alsoScope, sends, perToolScopes, acceptsOAuth } = request.routeOptions.config;
  if (token.viaOAuth && !acceptsOAuth) throw unauthorized(reply, 'This token was issued for /mcp only');
  if (scope === undefined) {
    if (perToolScopes !== true) {
      request.log.error({ route: request.routeOptions.url }, 'route behind requireApiToken declares no scope');
      throw new AppError(403, 'forbidden', 'This route is not available to API tokens');
    }
  } else {
    for (const needed of alsoScope ? [scope, alsoScope] : [scope]) {
      if (!token.scopes.includes(needed)) {
        throw new AppError(403, 'insufficient_scope', `This token does not have the "${needed}" scope`, { scope: needed });
      }
    }
  }

  if (sends && token.sendTo === 'none') {
    throw new AppError(403, 'send_not_allowed', 'This token cannot send mail: ask the user to send the draft');
  }

  await touchApiToken(db, token.id);
  request.user = { id: user._id, username: user.username, createdAt: user.createdAt };
  request.token = { id: token.id, scopes: token.scopes, sendTo: token.sendTo };
}

/**
 * Tier: upload link — SPEC §5.3. Registered on /uploads only.
 *  - Accepts only the `upl_…` secret of a link that is neither used nor expired. It is checked before
 *    the body is read; the handler then uses it up.
 *  - The admin token gets 403. API and session tokens get 401: they have their own upload route.
 *  - The API token that asked for the link must still be usable, and its user enabled.
 */
export async function requireUploadSecret(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const presented = bearerToken(request.headers.authorization);
  if (!presented) throw unauthorized(reply, 'Missing or invalid upload link');

  if (matchesDigest(presented, adminDigest(request.server.config))) {
    request.log.warn('admin token presented on a user route');
    throw new AppError(403, 'forbidden', 'The admin token is only accepted on /admin');
  }
  const grant = presented.startsWith('upl_') ? await request.server.uploadService.find(presented) : null;
  const { db } = request.server.mongo;
  const user = grant ? await findActiveUser(db, grant.userId) : null;
  if (!grant || !user || !(await isApiTokenUsable(db, grant.userId, grant.tokenId))) {
    throw unauthorized(reply, 'Missing or invalid upload link');
  }
  request.user = { id: user._id, username: user.username, createdAt: user.createdAt };
  request.upload = grant;
}
