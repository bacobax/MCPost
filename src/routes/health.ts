import type { FastifyPluginAsync } from 'fastify';

/**
 * GET /health — public liveness check. No auth, no secrets, no DB yet.
 * 200: { status: 'ok' }
 * Later: also report DB connectivity and watcher status (without account details).
 */
export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get('/health', async () => ({ status: 'ok' }));
};
