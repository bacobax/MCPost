import type { Db, MongoClient, ObjectId } from 'mongodb';
import type { AppConfig } from './config.js';
import type { Scope, SendTo } from './auth/scopes.js';
import type { AuthService } from './services/auth.js';
import type { MailboxService } from './services/mailboxes.js';
import type { MessageService } from './services/messages.js';
import type { DraftService } from './services/drafts.js';
import type { ThreadService } from './services/threads.js';
import type { ContactService } from './services/contacts.js';
import type { UploadService } from './services/uploads.js';
import type { OAuthService } from './services/oauth.js';
import type { UploadGrantDoc } from './db/collections.js';
import type { Watcher } from './services/watcher.js';
import type { EventBus } from './lib/events.js';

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
    /** Mailbox registration and credentials (src/services/mailboxes.ts). */
    mailboxService: MailboxService;
    /** Reading mail (src/services/messages.ts). */
    messageService: MessageService;
    /** Drafts and sending (src/services/drafts.ts). */
    draftService: DraftService;
    /** One-time upload links (src/services/uploads.ts). */
    uploadService: UploadService;
    /** The user's address book (src/services/contacts.ts). */
    contactService: ContactService;
    /** Connecting apps with OAuth (src/services/oauth.ts). null without a public address (SPEC §1.8). */
    oauthService: OAuthService | null;
    /** Follows mailboxes with active threads (src/services/watcher.ts). */
    watcher: Watcher;
    /** Counts one tracked conversation against the user's limit; throws 429 (SPEC §9). */
    limitTracking(request: import('fastify').FastifyRequest, reply?: import('fastify').FastifyReply): Promise<void>;
    limitMailRead(request: import('fastify').FastifyRequest, reply?: import('fastify').FastifyReply): Promise<void>;
    /** Counts one message sent with a token; throws 429 (SPEC §5.5). */
    limitTokenSend(request: import('fastify').FastifyRequest, reply?: import('fastify').FastifyReply): Promise<void>;
    /** In-process events (SPEC §7). */
    events: EventBus;
    /** Tracked conversations (src/services/threads.ts). */
    threadService: ThreadService;
  }

  interface FastifyRequest {
    /** Set by requireSession (/me/*) or requireApiToken (mail routes, /mcp). null until a guard has run. */
    user: AuthUser | null;
    /** Set by requireSession: the login (refresh-token family) this access token belongs to. */
    session: { familyId: ObjectId } | null;
    /** Set by requireApiToken: the API token making the request and what it may do. */
    token: { id: ObjectId; scopes: Scope[]; sendTo: SendTo } | null;
    /** Set by requireUploadSecret: the upload link making the request. */
    upload: UploadGrantDoc | null;
  }

  interface FastifyContextConfig {
    /** API token scope this route requires (SPEC §1.4). Checked by requireApiToken. */
    scope?: Scope;
    /** A second scope the route needs too: replying writes a draft that quotes mail. */
    alsoScope?: Scope;
    /** true = this route sends mail: a token with `sendTo: 'none'` is refused (SPEC §5.5). */
    sends?: boolean;
    /**
     * true = this route has no single scope because it checks scopes per tool (/mcp, SPEC §8).
     * A route behind requireApiToken with neither `scope` nor this is refused, so a forgotten
     * scope can never leave a route open to every token.
     */
    perToolScopes?: boolean;
    /** true = tokens of apps connected with OAuth work here (SPEC §1.8). They are issued for /mcp and nothing else. */
    acceptsOAuth?: boolean;
  }
}
