import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { requireApiToken } from '../src/auth/guards.js';
import { SCOPES, type Scope } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { registerErrorHandling } from '../src/lib/errors.js';
import { sha256Hex } from '../src/lib/tokens.js';
import { ROUTES } from './fixtures.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser, testConfig } from './helpers.js';

/** requireApiToken — SPEC §1.1, §1.4, §1.5. Probed through real mail routes. */

const config = testConfig();

describe('requireApiToken', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    await Promise.all([c.users.deleteMany({}), c.apiTokens.deleteMany({}), c.sessions.deleteMany({}), c.mailboxes.deleteMany({})]);
  });

  const list = (headers?: Record<string, string>) =>
    app.inject({ method: 'GET', url: '/mailboxes', ...(headers ? { headers } : {}) });

  async function aliceWith(scopes: readonly Scope[], opts?: { expiresAt?: Date | null }) {
    const userId = await seedUser(app, 'alice');
    return { userId, ...(await seedApiToken(app, userId, scopes, opts)) };
  }

  describe('credentials that are not an API token', () => {
    it.each([
      ['no header', undefined],
      ['an empty token', 'Bearer '],
      ['another scheme', 'Basic abc'],
      ['garbage', 'Bearer not-a-token'],
      ['an unknown mcp_ token', `Bearer mcp_${'a'.repeat(43)}`],
    ])('%s → 401 with the shared error format', async (_name, header) => {
      const res = await list(header === undefined ? undefined : { authorization: header });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json()).toMatchObject({ error: 'unauthorized', requestId: expect.any(String) });
    });

    it('the admin token → 403 (§1.1), and the value is not echoed', async () => {
      const res = await list(bearer(config.adminToken));
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('forbidden');
      expect(res.body).not.toContain(config.adminToken);
    });

    it('the admin token is refused on /mcp and on every mail route', async () => {
      for (const [method, url, , guard] of ROUTES) {
        if (guard !== 'apiToken') continue;
        const res = await app.inject({ method: method as 'GET', url, headers: bearer(config.adminToken) });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
      }
    });

    it('a session access token → 401: session tokens cannot call mail routes or /mcp', async () => {
      const { code } = await (await import('../src/repositories/invites.js')).createInvite(app.mongo.db, 48);
      const password = 'correct horse battery staple';
      await app.inject({ method: 'POST', url: '/auth/register', payload: { inviteCode: code, username: 'sam', password } });
      const login = (await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'sam', password } })).json();
      for (const [method, url, , guard] of ROUTES) {
        if (guard !== 'apiToken') continue;
        for (const token of [login.accessToken, login.refreshToken]) {
          const res = await app.inject({ method: method as 'GET', url, headers: bearer(token) });
          expect(res.statusCode, `${method} ${url}`).toBe(401);
        }
      }
    });
  });

  describe('a valid token', () => {
    it('passes, and only sees its own user', async () => {
      const alice = await aliceWith(['mail:read']);
      const res = await list(bearer(alice.token));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [] });
    });

    it('a token that expires in the future works; one that expired does not', async () => {
      const future = await aliceWith(['mail:read'], { expiresAt: new Date(Date.now() + 3_600_000) });
      expect((await list(bearer(future.token))).statusCode).toBe(200);
      await c.apiTokens.updateOne({ _id: future.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await list(bearer(future.token))).statusCode).toBe(401);
    });

    it('a revoked token → 401', async () => {
      const alice = await aliceWith(['mail:read']);
      await c.apiTokens.updateOne({ _id: alice.id }, { $set: { revokedAt: new Date() } });
      expect((await list(bearer(alice.token))).statusCode).toBe(401);
    });

    it('a disabled user → 401, even though the token itself was never revoked', async () => {
      const alice = await aliceWith(['mail:read']);
      await c.users.updateOne({ _id: alice.userId }, { $set: { disabled: true } });
      expect((await list(bearer(alice.token))).statusCode).toBe(401);
      expect((await c.apiTokens.findOne({ _id: alice.id }))?.revokedAt).toBeNull();
    });

    it('a deleted user → 401', async () => {
      const alice = await aliceWith(['mail:read']);
      await c.users.deleteOne({ _id: alice.userId });
      expect((await list(bearer(alice.token))).statusCode).toBe(401);
    });

    it('a token whose value was replaced by rotation: the old value is dead, the new one works', async () => {
      const userId = await seedUser(app, 'alice');
      const { rotateApiToken } = await import('../src/repositories/api-tokens.js');
      const { token: oldValue, id } = await seedApiToken(app, userId, ['mail:read']);
      const rotated = await rotateApiToken(app.mongo.db, userId, id);
      expect((await list(bearer(oldValue))).statusCode).toBe(401);
      expect((await list(bearer(rotated!.token))).statusCode).toBe(200);
    });

    it('the token value is never stored: only its hash', async () => {
      const alice = await aliceWith(['mail:read']);
      const doc = await c.apiTokens.findOne({ _id: alice.id });
      expect(doc?.tokenHash).toBe(sha256Hex(alice.token));
      expect(JSON.stringify(doc)).not.toContain(alice.token);
    });
  });

  describe('scopes (§1.4)', () => {
    it('a token without the route’s scope → 403 insufficient_scope, naming the scope', async () => {
      const alice = await aliceWith(['mail:read']);
      const res = await app.inject({
        method: 'POST',
        url: '/mailboxes',
        headers: bearer(alice.token),
        payload: { provider: 'gmail', address: 'a@gmail.com', appPassword: 'x' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'insufficient_scope', scope: 'mailboxes:write' });
    });

    it('the scope is checked after the token: an unknown token on a scoped route is 401, not 403', async () => {
      const res = await app.inject({ method: 'POST', url: '/mailboxes', headers: bearer(`mcp_${'b'.repeat(43)}`), payload: {} });
      expect(res.statusCode).toBe(401);
    });

    it('the LLM preset can neither register mailboxes nor send', async () => {
      const userId = await seedUser(app, 'alice');
      const { LLM_PRESET } = await import('../src/auth/scopes.js');
      const { token } = await seedApiToken(app, userId, LLM_PRESET);
      for (const [method, url] of [
        ['POST', '/mailboxes'],
        ['DELETE', `/mailboxes/${new ObjectId().toHexString()}`],
      ] as const) {
        const res = await app.inject({ method, url, headers: bearer(token) });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.json().error).toBe('insufficient_scope');
      }
      // Sending is not a scope at all: only a login session may, and an API token is not one.
      const sending = await app.inject({ method: 'POST', url: `/me/drafts/${new ObjectId().toHexString()}/send`, headers: bearer(token), payload: { rev: 0 } });
      expect(sending.statusCode).toBe(401);
    });

    /** What each mail route needs, written out so a change of scope is a deliberate edit (SPEC §1.4, §3 to §6). */
    const REQUIRED: Array<[method: string, url: string, scope: Scope]> = [
      ['GET', '/mailboxes', 'mail:read'],
      ['POST', '/mailboxes', 'mailboxes:write'],
      ['DELETE', '/mailboxes/0123456789abcdef01234567', 'mailboxes:write'],
      ['GET', '/messages', 'mail:read'],
      ['GET', '/mailboxes/0123456789abcdef01234567/messages', 'mail:read'],
      ['GET', '/mailboxes/0123456789abcdef01234567/messages/latest', 'mail:read'],
      ['GET', '/mailboxes/0123456789abcdef01234567/messages/42', 'mail:read'],
      ['GET', '/mailboxes/0123456789abcdef01234567/messages/42/conversation', 'mail:read'],
      ['GET', '/mailboxes/0123456789abcdef01234567/folders', 'mail:read'],
      ['POST', '/messages/search', 'mail:read'],
      ['POST', '/messages/batch', 'mail:read'],
      ['POST', '/mailboxes/0123456789abcdef01234567/drafts', 'drafts:write'],
      ['GET', '/drafts', 'drafts:write'],
      ['GET', '/drafts/0123456789abcdef01234567', 'drafts:write'],
      ['PATCH', '/drafts/0123456789abcdef01234567', 'drafts:write'],
      ['DELETE', '/drafts/0123456789abcdef01234567', 'drafts:write'],
      ['POST', '/drafts/0123456789abcdef01234567/send-request', 'drafts:write'],
      ['POST', '/drafts/0123456789abcdef01234567/send', 'drafts:write'],
      ['DELETE', '/drafts/0123456789abcdef01234567/send-request', 'drafts:write'],
      ['POST', '/mailboxes/0123456789abcdef01234567/messages/42/reply', 'drafts:write'],
      ['POST', '/mailboxes/0123456789abcdef01234567/messages/42/reply', 'mail:read'],
      ['POST', '/mailboxes/0123456789abcdef01234567/messages/42/forward', 'drafts:write'],
      ['POST', '/mailboxes/0123456789abcdef01234567/messages/42/forward', 'mail:read'],
      ['GET', '/mailboxes/0123456789abcdef01234567/messages/42/attachments/0', 'mail:read'],
      ['POST', '/drafts/0123456789abcdef01234567/attachments', 'drafts:write'],
      ['POST', '/drafts/0123456789abcdef01234567/attachments/from-message', 'drafts:write'],
      ['POST', '/drafts/0123456789abcdef01234567/attachments/from-message', 'mail:read'],
      ['GET', '/drafts/0123456789abcdef01234567/attachments/0123456789abcdef01234567', 'drafts:write'],
      ['DELETE', '/drafts/0123456789abcdef01234567/attachments/0123456789abcdef01234567', 'drafts:write'],
      ['POST', '/messages/organize', 'mail:organize'],
      ['GET', '/contacts', 'contacts:read'],
      ['PUT', '/contacts', 'contacts:write'],
      ['DELETE', '/contacts/0123456789abcdef01234567', 'contacts:write'],
      ['GET', '/threads', 'threads:read'],
      ['POST', '/threads', 'threads:write'],
      ['GET', '/threads/0123456789abcdef01234567', 'threads:read'],
      ['PATCH', '/threads/0123456789abcdef01234567', 'threads:write'],
      ['DELETE', '/threads/0123456789abcdef01234567', 'threads:write'],
    ];

    it('every mail route in the fixtures is in the table above (a new route needs a scope decision)', () => {
      const mail = ROUTES.filter(([, url, , guard]) => guard === 'apiToken' && !url.startsWith('/mcp'));
      const known = new Set(REQUIRED.map(([m, u]) => `${m} ${u.replace(/0123456789abcdef01234567|mbx1|drf1|thr1/g, ':id')}`));
      for (const [m, u] of mail) {
        expect(known.has(`${m} ${u.replace(/0123456789abcdef01234567|mbx1|drf1|thr1/g, ':id')}`), `${m} ${u}`).toBe(true);
      }
    });

    it.each(REQUIRED)('%s %s needs %s: a token with every OTHER scope gets 403 naming it', async (method, url, scope) => {
      const userId = await seedUser(app, `u-${Math.random().toString(36).slice(2, 8)}`);
      const { token } = await seedApiToken(app, userId, SCOPES.filter((s) => s !== scope));
      const res = await app.inject({ method: method as 'GET', url, headers: bearer(token) });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'insufficient_scope', scope });
    });

    it('/mcp checks scopes per tool, so any valid token reaches it', async () => {
      const alice = await aliceWith(['threads:read']);
      for (const method of ['POST', 'GET', 'DELETE'] as const) {
        const res = await app.inject({ method, url: '/mcp', headers: bearer(alice.token) });
        expect(res.statusCode, method).toBe(method === 'POST' ? 400 : 405); // the guard let it through
      }
      expect((await app.inject({ method: 'POST', url: '/mcp' })).statusCode).toBe(401);
    });

    it('a route behind the guard that declares no scope is refused (fails closed)', async () => {
      const alice = await aliceWith(SCOPES);
      const bare = Fastify({ logger: false });
      registerErrorHandling(bare);
      bare.decorate('config', app.config);
      bare.decorate('mongo', app.mongo);
      bare.decorateRequest('user', null);
      bare.decorateRequest('token', null);
      bare.addHook('onRequest', requireApiToken);
      bare.get('/open', async () => ({ ok: true }));
      bare.get('/scoped', { config: { scope: 'mail:read' } }, async () => ({ ok: true }));
      bare.get('/per-tool', { config: { perToolScopes: true } }, async () => ({ ok: true }));
      try {
        const get = (url: string) => bare.inject({ method: 'GET', url, headers: bearer(alice.token) });
        expect((await get('/open')).statusCode).toBe(403); // even a token with every scope
        expect((await get('/scoped')).statusCode).toBe(200);
        expect((await get('/per-tool')).statusCode).toBe(200);
      } finally {
        await bare.close();
      }
    });
  });

  describe('lastUsedAt (§1.4)', () => {
    it('is set on first use, and not rewritten within a minute', async () => {
      const alice = await aliceWith(['mail:read']);
      expect((await c.apiTokens.findOne({ _id: alice.id }))?.lastUsedAt).toBeNull();

      await list(bearer(alice.token));
      const first = (await c.apiTokens.findOne({ _id: alice.id }))?.lastUsedAt;
      expect(first).toBeInstanceOf(Date);

      await Promise.all([list(bearer(alice.token)), list(bearer(alice.token)), list(bearer(alice.token))]);
      expect((await c.apiTokens.findOne({ _id: alice.id }))?.lastUsedAt).toEqual(first);
    });

    it('is refreshed once the last use is more than a minute old', async () => {
      const alice = await aliceWith(['mail:read']);
      const old = new Date(Date.now() - 5 * 60_000);
      await c.apiTokens.updateOne({ _id: alice.id }, { $set: { lastUsedAt: old } });
      await list(bearer(alice.token));
      const after = (await c.apiTokens.findOne({ _id: alice.id }))!.lastUsedAt!;
      expect(after.getTime()).toBeGreaterThan(old.getTime() + 60_000);
    });

    it('is not touched by a refused request', async () => {
      const alice = await aliceWith(['mail:read']);
      await app.inject({ method: 'POST', url: '/mailboxes', headers: bearer(alice.token), payload: {} });
      expect((await c.apiTokens.findOne({ _id: alice.id }))?.lastUsedAt).toBeNull();
    });
  });

  describe('/me stays closed to API tokens (§1.4)', () => {
    it('an API token, even with every scope, cannot manage API tokens', async () => {
      const alice = await aliceWith(SCOPES);
      for (const [method, url] of [
        ['GET', '/me/api-tokens'],
        ['POST', '/me/api-tokens'],
        ['POST', `/me/api-tokens/${alice.id.toHexString()}/rotate`],
        ['DELETE', `/me/api-tokens/${alice.id.toHexString()}`],
      ] as const) {
        expect((await app.inject({ method, url, headers: bearer(alice.token) })).statusCode, `${method} ${url}`).toBe(401);
      }
      expect((await c.apiTokens.findOne({ _id: alice.id }))?.revokedAt).toBeNull();
    });
  });
});
