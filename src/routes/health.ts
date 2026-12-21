import type { FastifyPluginAsync } from 'fastify';

/**
 * GET /health — public liveness and readiness check. No auth, no secrets.  SPEC §9.2
 *
 * 200: { status: 'ok',       db: 'up' }
 * 503: { status: 'degraded', db: 'down' }   the database didn't answer a ping in time
 *
 * 503 lets a host's health check or load balancer see that the server can't do real work.
 * Later: also report mailbox watcher status (counts only, no account details).
 */
export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get('/health', async (request, reply) => {
    let dbUp = false;
    try {
      await app.mongo.db.command({ ping: 1 }, { timeoutMS: app.config.mongodbTimeoutMs });
      dbUp = true;
    } catch (err) {
      request.log.warn({ err }, 'health: database ping failed');
    }
    return dbUp
      ? reply.code(200).send({ status: 'ok', db: 'up' })
      : reply.code(503).send({ status: 'degraded', db: 'down' });
  });
};
