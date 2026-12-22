import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyPluginAsync } from 'fastify';

/** web/dist, found from src/routes/ (tsx, tests) and from dist/routes/ (built) alike. */
export const WEB_ROOT = fileURLToPath(new URL('../../web/dist', import.meta.url));

/** Only this origin, no inline script, no framing: a second line of defence for the tokens in memory. */
const CSP = [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * The web app — SPEC §1.7. Public static files under /app/ (they hold no data); `/` redirects there.
 * Nothing is registered until `npm run build:web` has run, so an API-only server still works.
 */
export const webRoutes: FastifyPluginAsync<{ root?: string }> = async (app, { root = WEB_ROOT }) => {
  if (!existsSync(root)) {
    app.log.info('web app not built (npm run build:web): serving the API only');
    return;
  }
  await app.register(fastifyStatic, {
    root,
    prefix: '/app/',
    redirect: true,
    setHeaders: (reply) => {
      reply.header('content-security-policy', CSP);
      reply.header('x-content-type-options', 'nosniff');
      reply.header('referrer-policy', 'no-referrer');
    },
  });
  app.get('/', async (_request, reply) => reply.redirect('/app/'));
};
