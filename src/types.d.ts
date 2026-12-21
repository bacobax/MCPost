import type { AppConfig } from './config.js';
import type { Scope } from './auth/scopes.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
  }

  interface FastifyContextConfig {
    /** API token scope this route requires (SPEC §1.4). Checked by requireApiToken. */
    scope?: Scope;
    /** true = the route is never exposed as an MCP tool (e.g. sending). Documentation aid. */
    restOnly?: boolean;
  }
}
