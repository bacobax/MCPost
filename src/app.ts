import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { AppConfig } from './config.js';
import { ensureIndexes } from './db/collections.js';
import { registerErrorHandling } from './lib/errors.js';
import { mongoPlugin } from './plugins/mongo.js';
import { createUserLimit, registerRateLimit } from './plugins/rate-limit.js';
import { healthRoutes } from './routes/health.js';
import { webRoutes } from './routes/web.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { meRoutes } from './routes/me.js';
import { mailRoutes } from './routes/mail/index.js';
import { mcpRoutes } from './routes/mcp.js';
import { oauthRoutes } from './routes/oauth.js';
import { uploadRoutes } from './routes/uploads.js';
import { createContactService } from './services/contacts.js';
import { createUploadService } from './services/uploads.js';
import { createOAuthService } from './services/oauth.js';
import { fetchClientDocument, type ClientDocumentFetcher } from './services/oauth-client.js';
import { createAuthService } from './services/auth.js';
import { createMailboxService } from './services/mailboxes.js';
import { verifyMailLogin, type MailVerifier } from './services/mail-verify.js';
import { imapMailReader, type MailReader } from './services/mail-reader.js';
import { imapMailOrganizer, type MailOrganizer } from './services/mail-organizer.js';
import { createMessageService } from './services/messages.js';
import { imapMailWriter, type MailWriter } from './services/mail-writer.js';
import { createDraftService } from './services/drafts.js';
import { imapThreadSource, type ThreadSource } from './services/thread-source.js';
import { createThreadService } from './services/threads.js';
import { createWatcher } from './services/watcher.js';
import { imapWatchSource, type WatchSource } from './services/watch-source.js';
import { createEventBus } from './lib/events.js';

export interface BuildAppOptions {
  /** false = no logging (tests). */
  logger?: boolean;
  /** Tests the IMAP and SMTP login when a mailbox is registered. Tests pass a fake, so no socket is opened. */
  mailVerifier?: MailVerifier;
  /** Reads mail over IMAP (SPEC §4). Tests pass a fake, so no socket is opened. */
  mailReader?: MailReader;
  /** Marks, moves and trashes over IMAP (SPEC §4.3). Tests pass a fake, so no socket is opened. */
  mailOrganizer?: MailOrganizer;
  /** Saves drafts over IMAP and sends over SMTP (SPEC §5). Tests pass a fake, so no socket is opened. */
  mailWriter?: MailWriter;
  /** The IMAP lookups behind thread tracking (SPEC §6). Tests pass a fake, so no socket is opened. */
  threadSource?: ThreadSource;
  /** The long-lived IMAP connections of the watcher (SPEC §6.4). Tests pass a fake. */
  watchSource?: WatchSource;
  /** Loads the document that identifies an app (SPEC §1.8). Tests pass a fake, so nothing is contacted. */
  clientDocumentFetcher?: ClientDocumentFetcher;
  /** Folder of the built web app (SPEC §1.7). Default: web/dist. Tests point it away, so a local build changes nothing. */
  webRoot?: string;
}

/**
 * Builds the Fastify app without listening, so tests can use `app.inject()`.
 * Connects to MongoDB while building: rejects if the database can't be reached.
 *
 * Each credential tier is its own encapsulated plugin with its own auth guard (SPEC §1):
 *   /health            public
 *   /admin/*           admin token only            (rate-limited)
 *   /auth/*            public                      (rate-limited)
 *   /me/*              session token only
 *   mail routes        API token + per-route scope
 *   /mcp               API token only
 *   /oauth/*           public: a one-time code or refresh token (rate-limited; only with a public address)
 *   /uploads           upload-link secret only     (rate-limited)
 */
export async function buildApp(config: AppConfig, opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    // Not the plain boolean (that trusts every hop, so the client IP would be an X-Forwarded-For entry the
    // client writes itself), and not a number (Fastify ignores hop counts and would trust nothing).
    // hop 0 is the connection's own peer: the proxy (SPEC §9).
    trustProxy: config.trustProxy ? (_address: string, hop: number) => hop === 0 : false,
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

  // Shared error format (SPEC §9.1) and zod request validation / response serialization.
  registerErrorHandling(app);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await registerRateLimit(app);
  app.decorate('limitTracking', createUserLimit(app, config.rateLimit.authMax, config.rateLimit.window));
  // Search, batch read and conversation: higher than the login limit, since triaging mail takes many calls.
  app.decorate('limitMailRead', createUserLimit(app, config.rateLimit.mailMax, config.rateLimit.window));
  // Apart from the limit of the user's own sends, so an assistant can't use those up.
  app.decorate('limitTokenSend', createUserLimit(app, config.rateLimit.authMax, config.rateLimit.window));
  await app.register(mongoPlugin, { uri: config.mongodbUri, timeoutMs: config.mongodbTimeoutMs });
  await ensureIndexes(app.mongo.db);
  app.decorate('authService', createAuthService(app.mongo.db, config, app.log));
  app.decorate(
    'oauthService',
    config.publicUrl
      ? createOAuthService(app.mongo.db, config, config.publicUrl, opts.clientDocumentFetcher ?? fetchClientDocument, app.log)
      : null,
  );
  app.decorate('mailboxService', createMailboxService(app.mongo.db, config, opts.mailVerifier ?? verifyMailLogin, app.log));
  app.decorate('messageService', createMessageService(app.mailboxService, opts.mailReader ?? imapMailReader, opts.mailOrganizer ?? imapMailOrganizer));
  app.decorate(
    'draftService',
    createDraftService(app.mongo.db, app.mailboxService, opts.mailReader ?? imapMailReader, opts.mailWriter ?? imapMailWriter, app.log, config.tokenSendsPerDay),
  );

  app.decorate('uploadService', createUploadService(app.mongo.db, app.draftService));
  app.decorate('contactService', createContactService(app.mongo.db));

  app.decorate('events', createEventBus());
  app.decorate(
    'watcher',
    createWatcher(app.mongo.db, app.mailboxService, opts.watchSource ?? imapWatchSource, app.events, app.log, config.watcher),
  );
  app.decorate(
    'threadService',
    createThreadService(app.mongo.db, app.mailboxService, opts.threadSource ?? imapThreadSource, app.watcher, app.log),
  );
  app.addHook('onReady', () => app.watcher.start());
  // Before onClose, where the database connection goes: a scan in progress must finish first.
  app.addHook('preClose', () => app.watcher.stop());

  // Filled in by the auth guard of each route group; null until then. Declared once, at the root,
  // so every plugin shares the same request shape.
  app.decorateRequest('user', null);
  app.decorateRequest('session', null);
  app.decorateRequest('token', null);
  app.decorateRequest('upload', null);

  await app.register(healthRoutes);
  await app.register(webRoutes, opts.webRoot === undefined ? {} : { root: opts.webRoot });
  if (config.adminRoutesEnabled) {
    await app.register(adminRoutes, { prefix: '/admin' });
  }
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(meRoutes, { prefix: '/me' });
  await app.register(mailRoutes);
  await app.register(mcpRoutes);
  if (app.oauthService && config.publicUrl) {
    await app.register(oauthRoutes, { service: app.oauthService, publicUrl: config.publicUrl });
  } else {
    app.log.info('PUBLIC_URL is not set: apps cannot connect with OAuth');
  }
  await app.register(uploadRoutes);

  return app;
}
