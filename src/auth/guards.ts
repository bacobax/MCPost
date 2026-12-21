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
 * Status: requireAdminToken is real (step 1). The other two still let requests through.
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
 * TODO (step 3):
 *  - Verify the short-lived access JWT (jose, 15 min) from `Authorization: Bearer <jwt>`.
 *  - Reject API tokens (`mcp_…`) and the admin token here with 401: API tokens can never
 *    manage API tokens (SPEC §1.4), so an LLM cannot widen its own rights.
 *  - Load the user on every request and reject if `disabled` (revoking sessions on disable
 *    is not enough on its own: an access JWT stays valid until it expires).
 *  - Attach `request.user = { id, username }`.
 */
export async function requireSession(_request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // pass-through (scaffold)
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
