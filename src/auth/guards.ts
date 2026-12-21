import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { bearerToken, matchesDigest, sha256 } from '../lib/tokens.js';

/*
 * Auth guards, one per credential tier (SPEC §1).
 * Each route plugin registers exactly one of these as an `onRequest` hook inside its own
 * encapsulated scope, so a tier's credential can never leak into another tier's routes.
 * Rate limits, where a tier has one, are registered before the guard (see src/plugins/rate-limit.ts).
 *
 * Status: requireAdminToken (step 1) and requireSession (step 3) are real; requireApiToken still lets requests through.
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
  void reply.header('www-authenticate', 'Bearer');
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
 * TODO (step 4):
 *  - Accept only `Authorization: Bearer mcp_…`; look up by SHA-256 hash; check not revoked/expired;
 *    update lastUsedAt (throttled).
 *  - If the presented value equals the admin token → 403 (SPEC §1.1), and log a warning without the value.
 *  - Reject if the token's user is `disabled`.
 *  - Check `request.routeOptions.config.scope` (when set) is in the token's scopes, else 403.
 *  - Attach `request.user = { id }` and `request.token = { id, scopes }`. Every query downstream
 *    filters by user id; another user's resource → 404, not 403 (SPEC §1.5).
 */
export async function requireApiToken(_request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // pass-through (scaffold)
}
