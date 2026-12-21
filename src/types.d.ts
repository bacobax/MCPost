import type { Db, MongoClient, ObjectId } from 'mongodb';
import type { AppConfig } from './config.js';
import type { Scope } from './auth/scopes.js';
import type { AuthService } from './services/auth.js';

/** The authenticated user of a request, set by the auth guard of the route group. */
export interface AuthUser {
  id: ObjectId;
  username: string;
  createdAt: Date;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    /** Set by src/plugins/mongo.ts. `db` is the database named in MONGODB_URI. */
    mongo: { client: MongoClient; db: Db };
    /** Registration, login and session tokens (src/services/auth.ts). */
    authService: AuthService;
  }

  interface FastifyRequest {
    /** Set by requireSession (/me/*) and, from step 4, requireApiToken. null until a guard has run. */
    user: AuthUser | null;
    /** Set by requireSession: the login (refresh-token family) this access token belongs to. */
    session: { familyId: ObjectId } | null;
  }

  interface FastifyContextConfig {
    /** API token scope this route requires (SPEC §1.4). Checked by requireApiToken. */
    scope?: Scope;
    /** true = the route is never exposed as an MCP tool (e.g. sending). Documentation aid. */
    restOnly?: boolean;
  }
}
