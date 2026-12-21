import type { FastifyReply, FastifyRequest } from 'fastify';

/*
 * Auth guards, one per credential tier (SPEC §1).
 * Each route plugin registers exactly one of these as an `onRequest` hook inside its own
 * encapsulated scope, so a tier's credential can never leak into another tier's routes.
 *
 * SCAFFOLD: every guard currently lets requests through. Handlers all answer 501 for now.
 */

/**
 * Tier: admin — SPEC §1.1. Registered on /admin/* only.
 * TODO:
 *  - Read `Authorization: Bearer <token>`; compare to config.adminToken with crypto.timingSafeEqual
 *    (equal-length buffers; hash both sides first so lengths always match).
 *  - Missing or wrong token → 401. Never log the header or the token.
 *  - Rate-limited (SPEC §9).
 */
export async function requireAdminToken(_request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // pass-through (scaffold)
}

/**
 * Tier: session — SPEC §1.3. Registered on /me/* only.
 * TODO:
 *  - Verify the short-lived access JWT (jose, 15 min) from `Authorization: Bearer <jwt>`.
 *  - Reject API tokens (`mcp_…`) and the admin token here with 401: API tokens can never
 *    manage API tokens (SPEC §1.4), so an LLM cannot widen its own rights.
 *  - Attach `request.user = { id, username }`.
 */
export async function requireSession(_request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // pass-through (scaffold)
}

/**
 * Tier: API token — SPEC §1.4, §1.5. Registered on the mail routes and on /mcp.
 * TODO:
 *  - Accept only `Authorization: Bearer mcp_…`; look up by SHA-256 hash; check not revoked/expired;
 *    update lastUsedAt (throttled).
 *  - If the presented value equals the admin token → 403 (SPEC §1.1), and log a warning without the value.
 *  - Check `request.routeOptions.config.scope` (when set) is in the token's scopes, else 403.
 *  - Attach `request.user = { id }` and `request.token = { id, scopes }`. Every query downstream
 *    filters by user id; another user's resource → 404, not 403 (SPEC §1.5).
 */
export async function requireApiToken(_request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // pass-through (scaffold)
}
