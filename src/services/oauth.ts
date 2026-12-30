import { ObjectId, type Db } from 'mongodb';
import type { FastifyBaseLogger } from 'fastify';
import type { Scope, SendTo } from '../auth/scopes.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { matchesDigest } from '../lib/tokens.js';
import { revokeApiToken } from '../repositories/api-tokens.js';
import {
  claimCode,
  claimRefreshToken,
  findCode,
  findLiveGrant,
  findRefreshToken,
  insertCode,
  insertGrant,
  insertRefreshToken,
  markReplayed,
  renewAccessToken,
  wasReplayed,
} from '../repositories/oauth.js';
import { findActiveUser } from '../repositories/users.js';
import { allowedRedirect, isLoopback, loadClient, type ClientDocumentFetcher, type OAuthClient } from './oauth-client.js';

/**
 * Connecting an app with OAuth 2.1 — SPEC §1.8: authorization code + PKCE for public clients, one
 * resource (`/mcp`). The user's own session approves a connection and chooses its rights; the token
 * endpoint only hands over, and later renews, exactly what was approved.
 */

export const CODE_TTL_SECONDS = 60;
export const ACCESS_TTL_SECONDS = 3600;

/** What the app put in the link to /oauth/authorize. */
export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  responseType?: string | undefined;
  codeChallenge?: string | undefined;
  codeChallengeMethod?: string | undefined;
  state?: string | undefined;
  resource?: string | undefined;
}

export interface AuthorizationDetails {
  client: { name: string; host: string };
  /** Where the browser goes afterwards. */
  redirectHost: string;
  /** The app is a program on the user's own computer. */
  loopback: boolean;
  /** Where Deny goes: back to the app, with nothing. */
  denyTo: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface OAuthService {
  /** Checks a request and says who is asking. Nothing is stored. */
  describe(request: AuthorizationRequest): Promise<AuthorizationDetails>;
  /** The user said yes. Returns where to send the browser, with a one-time code. */
  approve(userId: ObjectId, request: AuthorizationRequest, rights: { scopes: readonly Scope[]; sendTo: SendTo; expiresAt: Date | null }): Promise<string>;
  exchangeCode(input: { code: string; codeVerifier: string; clientId: string; redirectUri?: string | undefined; resource?: string | undefined }): Promise<TokenResponse>;
  refresh(input: { refreshToken: string; clientId: string; resource?: string | undefined }): Promise<TokenResponse>;
}

/** The token endpoint's errors carry the text under the name OAuth clients look for, too (RFC 6749 §5.2). */
export const oauthError = (code: string, message: string) => new AppError(400, code, message, { error_description: message });
const invalidGrant = () => oauthError('invalid_grant', 'This code or token is not valid any more');

/** The one thing a token from here is for. */
export const mcpResource = (publicUrl: string) => `${publicUrl}/mcp`;

export function createOAuthService(
  db: Db,
  config: Pick<AppConfig, 'auth'>,
  publicUrl: string,
  fetchDocument: ClientDocumentFetcher,
  log: FastifyBaseLogger,
): OAuthService {
  const resource = mcpResource(publicUrl);
  /** Left out = the only resource there is. The scheme and host may be written in capitals (RFC 3986). */
  const isOurs = (value: string | undefined) => {
    if (value === undefined) return true;
    return URL.canParse(value) && new URL(value).href.replace(/\/$/, '') === new URL(resource).href;
  };

  const backTo = (redirect: URL, params: Record<string, string | undefined>) => {
    const url = new URL(redirect);
    for (const [name, value] of Object.entries({ ...params, iss: publicUrl })) if (value !== undefined) url.searchParams.set(name, value);
    return url.href;
  };

  /** Checks in the order that matters: until the redirect address is known to be the app's, nothing may go there. */
  async function check(request: AuthorizationRequest): Promise<{ client: OAuthClient; redirect: URL; codeChallenge: string }> {
    const client = await loadClient(fetchDocument, request.clientId);
    const redirect = allowedRedirect(client, request.redirectUri);
    if (!redirect) throw new AppError(400, 'invalid_redirect_uri', 'This link would send you to an address the app has not registered');

    const refuse = (code: string, message: string) =>
      new AppError(400, code, message, { redirectTo: backTo(redirect, { error: code, error_description: message, state: request.state }) });
    if (request.responseType !== 'code') throw refuse('unsupported_response_type', 'Only response_type=code is supported');
    if (request.codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(request.codeChallenge ?? '')) {
      throw refuse('invalid_request', 'PKCE with S256 is required');
    }
    if (!isOurs(request.resource)) throw refuse('invalid_target', `This server only gives access to ${resource}`);
    return { client, redirect, codeChallenge: request.codeChallenge! };
  }

  /** Ends the connection: someone else may hold its tokens. */
  async function cutOff(userId: ObjectId, grantId: ObjectId, what: string): Promise<void> {
    await revokeApiToken(db, userId, grantId);
    log.warn({ userId: userId.toHexString(), tokenId: grantId.toHexString() }, `${what} used twice: connected app revoked`);
  }

  const accessExpiry = (grantExpiresAt: Date | null) =>
    new Date(Math.min(Date.now() + ACCESS_TTL_SECONDS * 1000, grantExpiresAt?.getTime() ?? Infinity));

  const newRefreshToken = (userId: ObjectId, grantId: ObjectId, clientId: string) =>
    insertRefreshToken(db, { userId, grantId, clientId, expiresAt: new Date(Date.now() + config.auth.refreshTokenTtlDays * 86_400_000) });

  const response = (access: string, refresh: string, accessExpiresAt: Date, scopes: readonly string[]): TokenResponse => ({
    access_token: access,
    token_type: 'Bearer',
    expires_in: Math.max(0, Math.floor((accessExpiresAt.getTime() - Date.now()) / 1000)),
    refresh_token: refresh,
    scope: scopes.join(' '),
  });

  return {
    async describe(request) {
      const { client, redirect } = await check(request);
      return {
        client: { name: client.name, host: client.host },
        redirectHost: redirect.host,
        loopback: isLoopback(redirect),
        denyTo: backTo(redirect, { error: 'access_denied', state: request.state }),
      };
    },

    async approve(userId, request, { scopes, sendTo, expiresAt }) {
      const { client, redirect, codeChallenge } = await check(request);
      const grantId = new ObjectId();
      const code = await insertCode(db, {
        userId,
        grantId,
        clientId: client.id,
        clientHost: client.host,
        name: client.name,
        redirectUri: request.redirectUri,
        codeChallenge,
        scopes: [...new Set(scopes)],
        sendTo,
        grantExpiresAt: expiresAt,
        expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000),
      });
      log.info({ userId: userId.toHexString(), tokenId: grantId.toHexString(), app: client.host }, 'app approved');
      return backTo(redirect, { code, state: request.state });
    },

    /**
     * Everything is checked before the code is used up, so a stranger who saw a code but lacks the
     * verifier can neither use nor spoil it. Whoever has both and comes second ends the connection.
     */
    async exchangeCode({ code, codeVerifier, clientId, redirectUri, resource: target }) {
      if (!isOurs(target)) throw oauthError('invalid_target', `This server only gives access to ${resource}`);
      const doc = await findCode(db, code);
      if (
        !doc ||
        doc.clientId !== clientId ||
        (redirectUri !== undefined && redirectUri !== doc.redirectUri) ||
        !matchesDigest(codeVerifier, Buffer.from(doc.codeChallenge, 'base64url'))
      ) {
        throw invalidGrant();
      }
      if (!(await claimCode(db, doc._id))) {
        // Marked first: if the other request hasn't stored the connection yet, it sees the mark afterwards.
        await markReplayed(db, doc._id);
        await cutOff(doc.userId, doc.grantId, 'authorization code');
        throw invalidGrant();
      }
      if (!(await findActiveUser(db, doc.userId))) throw invalidGrant();

      const accessExpiresAt = accessExpiry(doc.grantExpiresAt);
      const refresh = await newRefreshToken(doc.userId, doc.grantId, clientId);
      const access = await insertGrant(db, doc, accessExpiresAt);
      if (await wasReplayed(db, doc._id)) {
        await cutOff(doc.userId, doc.grantId, 'authorization code');
        throw invalidGrant();
      }
      return response(access, refresh, accessExpiresAt, doc.scopes);
    },

    /**
     * Rotates both tokens; the rights stay what the user approved. The connection's own document decides:
     * a revocation that lands at any point makes the last write fail.
     */
    async refresh({ refreshToken, clientId, resource: target }) {
      if (!isOurs(target)) throw oauthError('invalid_target', `This server only gives access to ${resource}`);
      const doc = await findRefreshToken(db, refreshToken);
      if (!doc || doc.clientId !== clientId) throw invalidGrant();
      if (doc.usedAt || !(await claimRefreshToken(db, doc._id))) {
        await cutOff(doc.userId, doc.grantId, 'refresh token');
        throw invalidGrant();
      }
      const [grant, user] = await Promise.all([findLiveGrant(db, doc.userId, doc.grantId), findActiveUser(db, doc.userId)]);
      if (!grant || !user) throw invalidGrant();

      const accessExpiresAt = accessExpiry(grant.expiresAt);
      const next = await newRefreshToken(doc.userId, doc.grantId, clientId);
      const access = await renewAccessToken(db, doc.userId, doc.grantId, accessExpiresAt);
      if (!access) throw invalidGrant();
      return response(access, next, accessExpiresAt, grant.scopes);
    },
  };
}
