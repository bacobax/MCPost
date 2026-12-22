import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { AppError } from '../lib/errors.js';

/**
 * Rate limiting — SPEC §9. Registered on the root with `global: false`: nothing is limited
 * unless a route group opts in with `rateLimitHook()`.
 *
 * Limits count per client IP (behind a proxy, set TRUST_PROXY=true so the real IP is used; one proxy hop is trusted).
 * The in-memory store is fine for one server process; several processes would need Redis.
 */
export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  await app.register(rateLimit, {
    global: false,
    // The returned error is thrown into the root error handler, so 429s use the shared error format.
    errorResponseBuilder: (_request, context) =>
      new AppError(429, 'rate_limited', `Too many requests, retry in ${context.after}`, {
        retryAfter: context.after,
      }),
  });
}

/**
 * An onRequest hook that enforces a limit for one route group.
 * Add it BEFORE the group's auth guard, so failed credential guesses are counted too.
 */
export function rateLimitHook(
  app: FastifyInstance,
  groupId: string,
  max: number,
  timeWindow: string,
  /** What to count by. Default: the client IP. Used after a guard, a user id is fairer than an IP. */
  keyGenerator?: (request: FastifyRequest) => string,
): onRequestAsyncHookHandler {
  return app.rateLimit({
    groupId,
    max,
    timeWindow,
    ...(keyGenerator ? { keyGenerator } : {}),
  }) as unknown as onRequestAsyncHookHandler;
}

/**
 * Tracking a conversation costs the provider several searches and downloads, so it is limited per user.
 * One counter for `POST /threads` and the MCP tool `track_thread`: create it once, after the plugin.
 */
export function createTrackingLimit(app: FastifyInstance, max: number, timeWindow: string): (request: FastifyRequest, reply?: FastifyReply) => Promise<void> {
  const check = app.createRateLimit({ max, timeWindow, keyGenerator: (request) => request.user?.id.toHexString() ?? request.ip });
  return async (request, reply) => {
    const result = await check(request);
    if (!result.isAllowed && result.isExceeded) {
      const after = `${result.ttlInSeconds} seconds`;
      void reply?.header('retry-after', result.ttlInSeconds);
      throw new AppError(429, 'rate_limited', `Too many requests, retry in ${after}`, { retryAfter: after });
    }
  };
}
