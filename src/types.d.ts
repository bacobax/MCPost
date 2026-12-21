import type { Db, MongoClient } from 'mongodb';
import type { AppConfig } from './config.js';
import type { Scope } from './auth/scopes.js';
import type { AuthService } from './services/auth.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    /** Set by src/plugins/mongo.ts. `db` is the database named in MONGODB_URI. */
    mongo: { client: MongoClient; db: Db };
    /** Registration, login and session tokens (src/services/auth.ts). */
    authService: AuthService;
  }

  interface FastifyContextConfig {
    /** API token scope this route requires (SPEC §1.4). Checked by requireApiToken. */
    scope?: Scope;
    /** true = the route is never exposed as an MCP tool (e.g. sending). Documentation aid. */
    restOnly?: boolean;
  }
}
