import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { SCOPES } from '../auth/scopes.js';
import { rateLimitHook } from '../plugins/rate-limit.js';
import { mcpResource, oauthError, type OAuthService } from '../services/oauth.js';

/**
 * Connecting an app with OAuth — SPEC §1.8. Not registered without a PUBLIC_URL.
 *
 * Auth: public. Nothing here gives access by itself: /oauth/authorize only opens the web app, where the
 * signed-in user decides (POST /me/oauth/approve), and /oauth/token needs a one-time code or a refresh token.
 */

/** The only parameters passed on to the web app. */
const FORWARDED = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource'] as const;

const value = z.string().min(1).max(4096);
const tokenBody = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code: value,
    code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
    client_id: value,
    redirect_uri: value.optional(),
    resource: value.optional(),
  }),
  z.object({ grant_type: z.literal('refresh_token'), refresh_token: value, client_id: value, resource: value.optional() }),
]);

export const oauthRoutes: FastifyPluginAsync<{ service: OAuthService; publicUrl: string }> = async (app, { service, publicUrl }) => {
  const limit = rateLimitHook(app, 'oauth', app.config.rateLimit.mailMax, app.config.rateLimit.window);
  const noStore = (reply: FastifyReply) => reply.header('cache-control', 'no-store');

  // OAuth sends forms. A parameter given twice is refused (RFC 6749 §3.2), not guessed at.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 32 * 1024 }, (_request, body, done) => {
    const params = new URLSearchParams(body as string);
    const names = [...params.keys()];
    if (new Set(names).size !== names.length) return done(oauthError('invalid_request', 'A parameter was given twice'));
    done(null, Object.fromEntries(params));
  });

  /**
   * GET /.well-known/oauth-protected-resource (and …/mcp) — where to log in for /mcp (RFC 9728).  §1.8
   * 200: { resource, resource_name, authorization_servers, scopes_supported, bearer_methods_supported }
   */
  const resourceMetadata = async () => ({
    resource: mcpResource(publicUrl),
    resource_name: 'MCPost',
    authorization_servers: [publicUrl],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
  });
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);

  /** GET /.well-known/oauth-authorization-server — how to log in (RFC 8414).  §1.8 */
  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/oauth/authorize`,
    token_endpoint: `${publicUrl}/oauth/token`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    // A refresh token always comes along; some clients only count on it when they can ask for it.
    scopes_supported: [...SCOPES, 'offline_access'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  }));

  /**
   * GET /oauth/authorize — an app sends the user's browser here.  §1.8
   * 302 to the web app's consent screen with the request. Nothing is checked or fetched yet: that takes a
   * signed-in user (POST /me/oauth/request). `scope` is dropped, because the user chooses the rights.
   */
  app.get('/oauth/authorize', { onRequest: limit }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const params = new URLSearchParams();
    // A repeated parameter arrives as a list: left out, so the consent screen refuses the request.
    for (const name of FORWARDED) if (typeof query[name] === 'string') params.set(name, query[name]);
    return noStore(reply).header('referrer-policy', 'no-referrer').redirect(`/app/#/authorize?${params.toString()}`);
  });

  /**
   * POST /oauth/token — exchange a code, or renew.  §1.8
   * Form (or JSON): grant_type=authorization_code, code, code_verifier, client_id, redirect_uri?, resource?
   *              or grant_type=refresh_token, refresh_token, client_id, resource?
   * 200: { access_token: "mcp_…", token_type: "Bearer", expires_in, refresh_token: "mcr_…", scope }
   *   The access token works on /mcp only. Both change at every renewal; the rights never do.
   * 400: the usual error shape plus error_description: invalid_request, unsupported_grant_type, invalid_target,
   *   or invalid_grant (unknown, expired, used, for another app, wrong verifier, revoked). Using a code or a
   *   refresh token a second time ends the connection.
   */
  app.post('/oauth/token', { onRequest: limit }, async (request, reply) => {
    void noStore(reply);
    const parsed = tokenBody.safeParse(request.body);
    if (!parsed.success) {
      const grant = (request.body as { grant_type?: unknown } | null)?.grant_type;
      if (typeof grant === 'string' && !['authorization_code', 'refresh_token'].includes(grant)) {
        throw oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
      }
      throw oauthError('invalid_request', 'A parameter is missing or malformed');
    }
    const body = parsed.data;
    if (body.grant_type === 'refresh_token') {
      return service.refresh({ refreshToken: body.refresh_token, clientId: body.client_id, resource: body.resource });
    }
    return service.exchangeCode({
      code: body.code,
      codeVerifier: body.code_verifier,
      clientId: body.client_id,
      redirectUri: body.redirect_uri,
      resource: body.resource,
    });
  });
};
