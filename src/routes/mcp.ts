import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { apiTokenContext } from '../auth/context.js';
import { requireApiToken } from '../auth/guards.js';
import { AppError } from '../lib/errors.js';
import { publicUrl } from '../lib/public-url.js';
import { buildMcpServer } from '../mcp/server.js';

/**
 * MCP endpoint — /mcp — SPEC §8. Streamable HTTP (@modelcontextprotocol/sdk), stateless: every POST
 * gets its own server, so the token is checked each time and there is no session to take over.
 *
 * Auth: user API token (`Bearer mcp_…`) only, made by the user or through OAuth (§1.8). A 401 says where to log in. The admin token → 403. Session tokens → 401.
 * The tools and the scope each needs are in src/mcp/server.ts.
 */

/** Forwarded to the transport. Never `authorization`. */
const FORWARDED = ['accept', 'content-type', 'mcp-protocol-version'];
const VERSION = '0.1.0';

/**
 * Browsers add Origin; MCP clients don't. There is no web UI, so any Origin is refused: comparing it
 * with Host would let a DNS-rebinding page through, where the two match.
 */
function checkOrigin(request: FastifyRequest): void {
  if (request.headers.origin !== undefined) {
    throw new AppError(403, 'forbidden', 'Requests from a web page are not accepted');
  }
}

function methodNotAllowed(_request: FastifyRequest, reply: FastifyReply): never {
  void reply.header('allow', 'POST');
  throw new AppError(405, 'method_not_allowed', 'This MCP server is stateless: use POST');
}

export const mcpRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireApiToken);
  const config = { perToolScopes: true, acceptsOAuth: true };

  /** POST /mcp — one JSON-RPC message (initialize, tools/list, tools/call, …). Batches are refused. */
  app.post('/mcp', { config }, async (request, reply) => {
    checkOrigin(request);
    // A batch could open many mailbox connections at once, and the protocol no longer has them.
    if (request.body === null || typeof request.body !== 'object' || Array.isArray(request.body)) {
      throw new AppError(400, 'bad_request', 'Send one JSON-RPC message');
    }

    const { user, token } = apiTokenContext(request);
    const server = buildMcpServer(
      {
        userId: user.id,
        scopes: token.scopes,
        log: request.log,
        mailboxes: app.mailboxService,
        isWatching: (id) => app.watcher.isWatching(id),
        messages: app.messageService,
        drafts: app.draftService,
        send:
          token.sendTo === 'none'
            ? null
            : {
                to: token.sendTo,
                async run(draftId, rev) {
                  await app.limitTokenSend(request);
                  return app.draftService.sendByToken(user.id, draftId, rev, token);
                },
              },
        threads: app.threadService,
        uploads: app.uploadService,
        contacts: app.contactService,
        tokenId: token.id,
        publicUrl: publicUrl(request.host),
        limitTracking: () => app.limitTracking(request),
        limitMailRead: () => app.limitMailRead(request),
      },
      VERSION,
    );
    // No sessionIdGenerator = stateless.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const name of FORWARDED) {
        const value = request.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const response = await transport.handleRequest(new Request('http://mcpost.invalid/mcp', { method: 'POST', headers }), {
        parsedBody: request.body,
      });
      const body = await response.text();
      const type = response.headers.get('content-type');
      if (type) void reply.header('content-type', type);
      return await reply.code(response.status).header('cache-control', 'no-store').send(body || undefined);
    } finally {
      await server.close();
    }
  });

  /** GET /mcp (server → client stream) and DELETE /mcp (end a session): neither exists without sessions. 405. */
  app.get('/mcp', { config }, methodNotAllowed);
  app.delete('/mcp', { config }, methodNotAllowed);
};
