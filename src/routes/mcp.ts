import type { FastifyPluginAsync } from 'fastify';
import { requireApiToken } from '../auth/guards.js';
import { notImplemented } from '../lib/not-implemented.js';

/**
 * MCP endpoint — /mcp — SPEC §8. Streamable HTTP transport (@modelcontextprotocol/sdk).
 *
 * Auth: user API token (`Bearer mcp_…`) only. The admin token → 403. Session tokens → 401.
 * Each tool checks the token's scopes, exactly like the REST routes:
 *   list_mailboxes, list_messages, get_message                   mail:read
 *   create_draft, update_draft, list_drafts, delete_draft        drafts:write
 *   track_thread, untrack_thread                                 threads:write
 *   list_threads, get_thread                                     threads:read
 * Never exposed: sending, mailbox registration, API token management, anything admin.
 * Tool results put email content in a separate, clearly delimited "untrusted" field (§8.1).
 */
export const mcpRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireApiToken);

  /** POST /mcp — client → server JSON-RPC messages (initialize, tools/list, tools/call, …). */
  app.post('/mcp', { config: { perToolScopes: true } }, notImplemented('§8'));

  /** GET /mcp — optional SSE stream for server → client messages on an existing session. */
  app.get('/mcp', { config: { perToolScopes: true } }, notImplemented('§8'));

  /** DELETE /mcp — client ends its session (Mcp-Session-Id header). */
  app.delete('/mcp', { config: { perToolScopes: true } }, notImplemented('§8'));
};
