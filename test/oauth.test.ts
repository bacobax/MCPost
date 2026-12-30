import { createHash, randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SCOPES } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { setUserDisabled } from '../src/repositories/users.js';
import { allowedRedirect, clientIdUrl, fetchClientDocument, isPublicAddress, loadClient } from '../src/services/oauth-client.js';
import { bearer, buildTestApp, closeTestApp, loginUser, seedApiToken } from './helpers.js';

/** Connecting apps with OAuth — SPEC §1.8. App descriptions come from a fake: nothing is contacted. */

const BASE = 'https://mcpost.test';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const CODEX = 'https://chatgpt.com/oauth/codex/client.json';
const BACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

const DOCS: Record<string, unknown> = {
  // What ChatGPT is known to publish: it prefers a signed key, and lists `none`.
  [CHATGPT]: {
    client_id: CHATGPT,
    client_name: 'ChatGPT',
    redirect_uris: [BACK],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  },
  // Codex registers its address without the port it will listen on.
  [CODEX]: { client_id: CODEX, client_name: 'Codex', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' },
};

const fetchDoc = async (url: URL) => {
  if (!(url.href in DOCS)) throw new Error('connect ECONNREFUSED 10.0.0.1');
  return JSON.stringify(DOCS[url.href]);
};

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

describe('oauth', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  let userId: ObjectId;
  let session: { authorization: string };
  let proof: ReturnType<typeof pkce>;

  beforeAll(async () => {
    app = await buildTestApp({}, { clientDocumentFetcher: fetchDoc });
    c = collections(app.mongo.db);
    ({ userId, session } = await loginUser(app, 'ann'));
  });
  afterAll(() => closeTestApp(app));
  beforeEach(() => {
    proof = pkce();
  });

  const asked = (over: Record<string, unknown> = {}) => ({
    client_id: CHATGPT,
    redirect_uri: BACK,
    response_type: 'code',
    code_challenge: proof.challenge,
    code_challenge_method: 'S256',
    state: 'st&te=1',
    resource: `${BASE}/mcp`,
    ...over,
  });
  const describeApp = (over = {}, headers: Record<string, string> = session) =>
    app.inject({ method: 'POST', url: '/me/oauth/request', headers, payload: asked(over) });
  const approve = (body: object = {}, over = {}, headers: Record<string, string> = session) =>
    app.inject({ method: 'POST', url: '/me/oauth/approve', headers, payload: { request: asked(over), scopes: ['mail:read'], ...body } });
  const token = (form: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(form).toString(),
    });
  const getCode = async (body = {}, over = {}, headers = session) => {
    const res = await approve(body, over, headers);
    expect(res.statusCode, res.body).toBe(200);
    return new URL(res.json().redirectTo).searchParams.get('code')!;
  };
  const exchange = (code: string, over: Record<string, string> = {}) =>
    token({ grant_type: 'authorization_code', code, code_verifier: proof.verifier, client_id: CHATGPT, redirect_uri: BACK, resource: `${BASE}/mcp`, ...over });
  const renew = (refresh_token: string, over: Record<string, string> = {}) => token({ grant_type: 'refresh_token', refresh_token, client_id: CHATGPT, ...over });
  const connect = async (body = {}, headers = session) => {
    const res = await exchange(await getCode(body, {}, headers));
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { access_token: string; refresh_token: string; expires_in: number; scope: string };
  };
  const mcp = (value?: string) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream', ...(value ? bearer(value) : {}) },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
  const tools = async (value: string) => ((await mcp(value)).json().result.tools as { name: string }[]).map((t) => t.name);
  const grantOf = async (access: string) =>
    (await c.apiTokens.findOne({ tokenHash: createHash('sha256').update(access).digest('hex') }))!;

  describe('discovery', () => {
    it('a 401 on /mcp leads to the login, one step at a time', async () => {
      const res = await mcp();
      expect(res.statusCode).toBe(401);
      const url = /resource_metadata="([^"]+)"/.exec(String(res.headers['www-authenticate']))![1]!;
      expect(url).toBe(`${BASE}/.well-known/oauth-protected-resource/mcp`);
      expect(res.headers['www-authenticate']).not.toContain('invalid_token');
      expect((await mcp('mcp_wrong')).headers['www-authenticate']).toContain('error="invalid_token"');

      const resource = (await app.inject(new URL(url).pathname)).json();
      expect(resource).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
      expect((await app.inject('/.well-known/oauth-protected-resource')).json()).toEqual(resource);

      const server = (await app.inject('/.well-known/oauth-authorization-server')).json();
      expect(server).toMatchObject({
        issuer: BASE,
        authorization_endpoint: `${BASE}/oauth/authorize`,
        token_endpoint: `${BASE}/oauth/token`,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    });

    it('uses PUBLIC_URL, never the Host header', async () => {
      const res = await app.inject({ url: '/.well-known/oauth-authorization-server', headers: { host: 'evil.test' } });
      expect(res.body).not.toContain('evil');
    });

    it('mail routes, where such a token would not work, do not point there', async () => {
      expect((await app.inject('/drafts')).headers['www-authenticate']).toBe('Bearer');
    });

    it('is off without a public address', async () => {
      const off = await buildTestApp({ publicUrl: null });
      try {
        for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/oauth/authorize']) {
          expect((await off.inject(url)).statusCode).toBe(404);
        }
        expect((await off.inject({ method: 'POST', url: '/mcp' })).headers['www-authenticate']).toBe('Bearer');
      } finally {
        await closeTestApp(off);
      }
    });
  });

  describe('GET /oauth/authorize', () => {
    it('hands the request to the web app, whatever it holds, and stays on this server', async () => {
      const query = new URLSearchParams({ ...asked(), scope: 'everything', evil: '1' });
      const res = await app.inject(`/oauth/authorize?${query}`);
      expect(res.statusCode).toBe(302);
      const location = String(res.headers.location);
      expect(location.startsWith('/app/#/authorize?')).toBe(true);
      expect(Object.fromEntries(new URLSearchParams(location.split('?')[1]))).toEqual(asked());
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('drops a parameter given twice, so the request is refused later', async () => {
      const res = await app.inject(`/oauth/authorize?client_id=${encodeURIComponent(CHATGPT)}&client_id=x`);
      expect(res.headers.location).toBe('/app/#/authorize?');
    });
  });

  describe('who is asking', () => {
    it('names the app and where the browser goes next', async () => {
      const res = await describeApp();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ client: { name: 'ChatGPT', host: 'chatgpt.com' }, redirectHost: 'chatgpt.com', loopback: false });
      const deny = new URL(res.json().denyTo);
      expect(deny.origin + deny.pathname).toBe(BACK);
      expect(Object.fromEntries(deny.searchParams)).toEqual({ error: 'access_denied', state: 'st&te=1', iss: BASE });
    });

    it('a program on the computer may listen on any port', async () => {
      const res = await describeApp({ client_id: CODEX, redirect_uri: 'http://127.0.0.1:51234/callback' });
      expect(res.json()).toMatchObject({ client: { name: 'Codex' }, loopback: true, redirectHost: '127.0.0.1:51234' });
    });

    it('an address the app has not registered gets nothing, not even an error', async () => {
      for (const redirect_uri of [`${BACK}/x`, `${BACK}?a=1`, 'https://evil.test/', 'http://chatgpt.com/connector_platform_oauth_redirect', 'javascript:alert(1)', 'nonsense', 'http://127.0.0.1/callback']) {
        for (const res of [await describeApp({ redirect_uri }), await approve({}, { redirect_uri })]) {
          expect(res.statusCode, redirect_uri).toBe(400);
          expect(res.json().error).toBe('invalid_redirect_uri');
          expect(res.json().redirectTo).toBeUndefined();
        }
      }
    });

    it('other faults name the way back to the app', async () => {
      for (const [over, error] of [
        [{ response_type: 'token' }, 'unsupported_response_type'],
        [{ code_challenge_method: 'plain' }, 'invalid_request'],
        [{ code_challenge: undefined }, 'invalid_request'],
        [{ code_challenge: 'short' }, 'invalid_request'],
        [{ resource: 'https://other.test/mcp' }, 'invalid_target'],
      ] as const) {
        const res = await approve({}, over);
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe(error);
        const back = new URL(res.json().redirectTo);
        expect(back.origin + back.pathname).toBe(BACK);
        expect(back.searchParams.get('error')).toBe(error);
        expect(back.searchParams.get('code')).toBeNull();
      }
    });

    it('an app that cannot be loaded is refused without saying why', async () => {
      const res = await describeApp({ client_id: 'https://internal.test/client.json' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_client');
      expect(res.body).not.toMatch(/ECONNREFUSED|10\.0/);
    });
  });

  describe('approving', () => {
    it('needs a session: no token can connect an app, OAuth ones included', async () => {
      const full = await seedApiToken(app, userId, SCOPES, { sendTo: 'anyone' });
      const { access_token, refresh_token } = await connect({ scopes: [...SCOPES] });
      for (const value of [full.token, access_token, refresh_token]) {
        expect((await approve({}, {}, bearer(value))).statusCode).toBe(401);
        expect((await describeApp({}, bearer(value))).statusCode).toBe(401);
        expect((await app.inject({ url: '/me/api-tokens', headers: bearer(value) })).statusCode).toBe(401);
      }
      expect((await approve({}, {}, bearer(app.config.adminToken))).statusCode).toBe(403);
    });

    it('follows the rules of a token the user makes', async () => {
      expect((await approve({ scopes: [] })).statusCode).toBe(400);
      expect((await approve({ scopes: ['mail:send'] })).statusCode).toBe(400);
      expect((await approve({ scopes: ['mail:read'], sendTo: 'anyone' })).statusCode).toBe(400);
      expect((await approve({ expiresAt: new Date(Date.now() - 1000).toISOString() })).statusCode).toBe(400);
      expect((await approve({ scopes: ['drafts:write'], sendTo: 'approved' })).statusCode).toBe(200);
    });

    it('sends the browser back with a code, the state and who issued it', async () => {
      const url = new URL((await approve()).json().redirectTo);
      expect(url.origin + url.pathname).toBe(BACK);
      expect(url.searchParams.get('state')).toBe('st&te=1');
      expect(url.searchParams.get('iss')).toBe(BASE);
      expect(url.searchParams.get('code')).toMatch(/^mcc_[\w-]{43}$/);
    });
  });

  describe('POST /oauth/token', () => {
    it('gives exactly what the user chose, every scope and every way of sending', async () => {
      for (const sendTo of ['none', 'approved', 'anyone'] as const) {
        const { access_token } = await connect({ scopes: [...SCOPES], sendTo });
        const grant = await grantOf(access_token);
        expect(grant).toMatchObject({ userId, name: 'ChatGPT', scopes: [...SCOPES], sendTo, expiresAt: null });
        expect((await tools(access_token)).includes('send_draft')).toBe(sendTo !== 'none');
      }
      const { access_token, scope, expires_in } = await connect({ scopes: ['contacts:read'] });
      expect(scope).toBe('contacts:read');
      expect(expires_in).toBeGreaterThan(3500);
      expect(await tools(access_token)).toEqual(['find_contacts']);
    });

    it('works on /mcp and nowhere else', async () => {
      const { access_token, refresh_token } = await connect({ scopes: [...SCOPES] });
      expect((await mcp(access_token)).statusCode).toBe(200);
      for (const url of ['/drafts', '/mailboxes', '/contacts', '/threads']) {
        expect((await app.inject({ url, headers: bearer(access_token) })).statusCode, url).toBe(401);
      }
      expect((await mcp(refresh_token)).statusCode).toBe(401);
    });

    it('stores only hashes', async () => {
      const code = await getCode();
      const { access_token, refresh_token } = (await exchange(code)).json();
      const db = JSON.stringify([await c.oauthCodes.find().toArray(), await c.oauthRefreshTokens.find().toArray(), await c.apiTokens.find().toArray()]);
      for (const secret of [code, access_token, refresh_token]) expect(db).not.toContain(secret);
    });

    it('a wrong verifier, app, address or resource gets nothing, and does not spoil the code', async () => {
      const code = await getCode();
      for (const [over, error] of [
        [{ code_verifier: pkce().verifier }, 'invalid_grant'],
        [{ client_id: CODEX }, 'invalid_grant'],
        [{ redirect_uri: 'https://evil.test/' }, 'invalid_grant'],
        [{ resource: 'https://other.test/mcp' }, 'invalid_target'],
        [{ code: `mcc_${'a'.repeat(43)}` }, 'invalid_grant'],
      ] as [Record<string, string>, string][]) {
        const res = await exchange(code, over);
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ error, error_description: expect.any(String) });
        expect(res.headers['cache-control']).toBe('no-store');
      }
      expect((await exchange(code)).statusCode).toBe(200);
    });

    it('a code used twice ends the connection it made', async () => {
      const code = await getCode();
      const { access_token, refresh_token } = (await exchange(code)).json();
      expect((await mcp(access_token)).statusCode).toBe(200);
      expect((await exchange(code)).json().error).toBe('invalid_grant');
      expect((await mcp(access_token)).statusCode).toBe(401);
      expect((await renew(refresh_token)).statusCode).toBe(400);
    });

    it('a code raced by several requests leaves no working token', async () => {
      const code = await getCode();
      const results = await Promise.all(Array.from({ length: 5 }, () => exchange(code)));
      expect(results.filter((r) => r.statusCode === 200).length).toBeLessThanOrEqual(1);
      for (const r of results) if (r.statusCode === 200) expect((await mcp(r.json().access_token)).statusCode).toBe(401);
    });

    it('a code expires', async () => {
      const code = await getCode();
      await c.oauthCodes.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });
      expect((await exchange(code)).json().error).toBe('invalid_grant');
    });

    it('names malformed requests the OAuth way', async () => {
      expect((await token({ grant_type: 'password', username: 'ann' })).json().error).toBe('unsupported_grant_type');
      expect((await token({ grant_type: 'authorization_code', code: 'x' })).json().error).toBe('invalid_request');
      expect((await token({})).json().error).toBe('invalid_request');
      const twice = await app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'grant_type=refresh_token&client_id=a&client_id=b',
      });
      expect(twice.json().error).toBe('invalid_request');
      expect((await app.inject({ method: 'POST', url: '/oauth/token' })).json().error).toBe('invalid_request');
    });

    it('is rate-limited', async () => {
      const slow = await buildTestApp({ rateLimit: { authMax: 1000, adminMax: 1000, mailMax: 2, window: '1 minute' } });
      try {
        const codes = [];
        for (let i = 0; i < 3; i++) codes.push((await slow.inject({ method: 'POST', url: '/oauth/token' })).statusCode);
        expect(codes).toEqual([400, 400, 429]);
      } finally {
        await closeTestApp(slow);
      }
    });
  });

  describe('renewing', () => {
    it('replaces both tokens and keeps the connection and its rights', async () => {
      const first = await connect({ scopes: ['drafts:write'], sendTo: 'approved' });
      const before = await grantOf(first.access_token);
      const res = await renew(first.refresh_token, { scope: SCOPES.join(' ') });
      expect(res.statusCode, res.body).toBe(200);
      const next = res.json();
      expect(next.scope).toBe('drafts:write');
      expect((await mcp(first.access_token)).statusCode).toBe(401);
      expect((await mcp(next.access_token)).statusCode).toBe(200);
      const after = await grantOf(next.access_token);
      expect(after).toMatchObject({ _id: before._id, scopes: ['drafts:write'], sendTo: 'approved' });
      expect((await renew(next.refresh_token)).statusCode).toBe(200);
    });

    it('an old access token stops after its hour, and renewing still works', async () => {
      const t = await connect();
      await c.apiTokens.updateOne({ _id: (await grantOf(t.access_token))._id }, { $set: { 'oauth.accessExpiresAt': new Date(Date.now() - 1) } });
      expect((await mcp(t.access_token)).statusCode).toBe(401);
      expect((await renew(t.refresh_token)).statusCode).toBe(200);
    });

    it('a refresh token used twice ends the connection, and only that one', async () => {
      const other = await connect();
      const first = await connect();
      const next = (await renew(first.refresh_token)).json();
      expect((await renew(first.refresh_token)).json().error).toBe('invalid_grant');
      expect((await mcp(next.access_token)).statusCode).toBe(401);
      expect((await renew(next.refresh_token)).statusCode).toBe(400);
      expect((await mcp(other.access_token)).statusCode).toBe(200);
      expect((await app.inject({ url: '/me', headers: session })).statusCode).toBe(200);
    });

    it('several at once leave no working token', async () => {
      const { refresh_token } = await connect();
      const results = await Promise.all(Array.from({ length: 5 }, () => renew(refresh_token)));
      expect(results.filter((r) => r.statusCode === 200).length).toBeLessThanOrEqual(1);
      for (const r of results) if (r.statusCode === 200) expect((await mcp(r.json().access_token)).statusCode).toBe(401);
    });

    it('needs the same app, and does not punish the owner for another’s try', async () => {
      const t = await connect();
      expect((await renew(t.refresh_token, { client_id: CODEX })).statusCode).toBe(400);
      expect((await renew(t.refresh_token)).statusCode).toBe(200);
    });

    it('never outlives the date the user set', async () => {
      const t = await connect({ expiresAt: new Date(Date.now() + 600_000).toISOString() });
      expect(t.expires_in).toBeLessThanOrEqual(600);
      await c.apiTokens.updateOne({ _id: (await grantOf(t.access_token))._id }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      expect((await mcp(t.access_token)).statusCode).toBe(401);
      expect((await renew(t.refresh_token)).statusCode).toBe(400);
    });
  });

  describe('managing it', () => {
    it('is listed like a token, can be revoked at once, and cannot be rotated by hand', async () => {
      const t = await connect();
      const id = (await grantOf(t.access_token))._id.toHexString();
      const { items } = (await app.inject({ url: '/me/api-tokens', headers: session })).json();
      expect(items.find((i: { id: string }) => i.id === id)).toMatchObject({ name: 'ChatGPT', appHost: 'chatgpt.com', scopes: ['mail:read'], sendTo: 'none' });
      expect((await app.inject({ method: 'POST', url: `/me/api-tokens/${id}/rotate`, headers: session })).statusCode).toBe(404);
      expect((await mcp(t.access_token)).statusCode).toBe(200);
      expect((await app.inject({ method: 'DELETE', url: `/me/api-tokens/${id}`, headers: session })).statusCode).toBe(204);
      expect((await mcp(t.access_token)).statusCode).toBe(401);
      expect((await renew(t.refresh_token)).statusCode).toBe(400);
    });

    it('disabling the user ends it, an approval not yet exchanged included; deleting them removes everything', async () => {
      const bob = await loginUser(app, 'bob');
      const t = await connect({}, bob.session);
      const code = await getCode({}, {}, bob.session);
      await setUserDisabled(app.mongo.db, bob.userId, true);
      expect((await mcp(t.access_token)).statusCode).toBe(401);
      expect((await renew(t.refresh_token)).statusCode).toBe(400);
      expect((await exchange(code)).statusCode).toBe(400);
      const res = await app.inject({ method: 'DELETE', url: `/admin/users/${bob.userId.toHexString()}`, headers: bearer(app.config.adminToken) });
      expect(res.statusCode).toBe(204);
      for (const col of [c.oauthCodes, c.oauthRefreshTokens, c.apiTokens]) {
        expect(await (col as typeof c.oauthCodes).countDocuments({ userId: bob.userId })).toBe(0);
      }
    });
  });
});

describe('app descriptions', () => {
  const base = { client_id: CHATGPT, client_name: 'X', redirect_uris: [BACK] };
  const load = (doc: unknown) => loadClient(async () => (typeof doc === 'string' ? doc : JSON.stringify(doc)), CHATGPT);

  it('must be valid, name their own address and allow public clients', async () => {
    await expect(load(base)).resolves.toMatchObject({ name: 'X', host: 'chatgpt.com' });
    for (const bad of [
      'not json',
      { ...base, client_id: CODEX },
      { ...base, client_name: undefined },
      { ...base, redirect_uris: [] },
      { ...base, token_endpoint_auth_method: 'private_key_jwt' },
      { ...base, token_endpoint_auth_method: 'client_secret_post' },
    ]) {
      await expect(load(bad)).rejects.toMatchObject({ code: 'invalid_client' });
    }
  });

  it('cannot play tricks with their name', async () => {
    expect((await load({ ...base, client_name: `Chat\u202eGPT\n\u200b  ${'x'.repeat(200)}` })).name).toMatch(/^Chat GPT x{55}$/);
    expect((await load({ ...base, client_name: '\u200b' })).name).toBe('chatgpt.com');
  });

  it('live only at a plain public https address', () => {
    expect(clientIdUrl(CHATGPT).hostname).toBe('chatgpt.com');
    for (const bad of [
      'http://chatgpt.com/c.json', 'https://chatgpt.com', 'https://chatgpt.com/', 'https://chatgpt.com:8443/c', 'https://u:p@chatgpt.com/c',
      'https://127.0.0.1/c', 'https://2130706433/c', 'https://[::1]/c', 'https://localhost/c', 'https://chatgpt.com/c#x', 'https://CHATGPT.com/c',
      'https://chatgpt.com/a/../c', 'https://chatgpt.com./c', 'file:///etc/passwd', 'chatgpt', '',
    ]) {
      expect(() => clientIdUrl(bad), bad).toThrow();
    }
  });

  it('are never fetched from inside the network', () => {
    for (const ip of ['1.1.1.1', '104.18.32.47', '2606:4700::6812:202f']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:1.1.1.1', '64:ff9b::7f00:1',
      '2002:7f00:1::', '2001::1', '2001:db8::1', 'ff02::1', 'nonsense',
    ]) expect(isPublicAddress(ip), ip).toBe(false);
  });

  it('a name that leads inside the network is refused before anything is sent', async () => {
    await expect(fetchClientDocument(new URL('https://localhost/client.json'))).rejects.toThrow('not a public address');
  });

  it('loopback addresses match on any port, but not on another host or path', () => {
    const app = { redirectUris: ['http://127.0.0.1/callback', 'http://localhost:3000/cb', 'http://evil.test/x', 'com.app:/cb'] };
    for (const ok of ['http://127.0.0.1:9/callback', 'http://127.0.0.1/callback', 'http://localhost:4000/cb']) expect(allowedRedirect(app, ok), ok).not.toBeNull();
    for (const bad of [
      'http://127.0.0.1:9/other', 'http://localhost:9/callback', 'http://127.0.0.1:9/callback?x=1', 'http://127.0.0.1:9/callback#x',
      'http://u@127.0.0.1:9/callback', 'https://127.0.0.1/callback', 'http://127.0.0.1.evil.test/callback', 'http://evil.test/x', 'com.app:/cb',
    ]) expect(allowedRedirect(app, bad), bad).toBeNull();
  });
});
