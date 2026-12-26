import type { FastifyPluginAsync } from 'fastify';
import { requireApiToken } from '../../auth/guards.js';
import { mailboxRoutes } from './mailboxes.js';
import { messageRoutes } from './messages.js';
import { draftRoutes } from './drafts.js';
import { threadRoutes } from './threads.js';
import { contactRoutes } from './contacts.js';

/**
 * Mail routes — /mailboxes, /messages, /drafts, /contacts, /threads — SPEC §3–§6.
 *
 * Auth: user API token (`Bearer mcp_…`) only. Each route declares the scope it needs in
 * `config.scope`; requireApiToken checks it. The admin token is refused with 403.
 * Ownership: every query is filtered by the token's user; another user's resource → 404.
 */
export const mailRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireApiToken);

  await app.register(mailboxRoutes);
  await app.register(messageRoutes);
  await app.register(draftRoutes);
  await app.register(threadRoutes);
  await app.register(contactRoutes);
};
