import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import { healthRoutes } from './routes/health.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { meRoutes } from './routes/me.js';
import { mailRoutes } from './routes/mail/index.js';
import { mcpRoutes } from './routes/mcp.js';

export interface BuildAppOptions {
  /** false = no logging (tests). */
  logger?: boolean;
}

/**
 * Builds the Fastify app without listening, so tests can use `app.inject()`.
 *
 * Each credential tier is its own encapsulated plugin with its own auth guard (SPEC §1):
 *   /health            public
 *   /admin/*           admin token only
 *   /auth/*            public (rate-limited)
 *   /me/*              session token only
 *   mail routes        API token + per-route scope
 *   /mcp               API token only
 */
export async function buildApp(config: AppConfig, opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            level: config.logLevel,
            // Belt and braces: never log credentials, even if a serializer starts including headers.
            redact: {
              paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.appPassword'],
              censor: '[redacted]',
            },
          },
  });

  app.decorate('config', config);

  await app.register(healthRoutes);
  if (config.adminRoutesEnabled) {
    await app.register(adminRoutes, { prefix: '/admin' });
  }
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(meRoutes, { prefix: '/me' });
  await app.register(mailRoutes);
  await app.register(mcpRoutes);

  return app;
}
