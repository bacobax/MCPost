import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { ObjectId } from 'mongodb';
import { LLM_PRESET, SCOPES } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { sha256Hex } from '../src/lib/tokens.js';
import { createInvite } from '../src/repositories/invites.js';
import { ACCESS_TOKEN_AUDIENCE, ACCESS_TOKEN_ISSUER } from '../src/services/auth.js';
import { buildTestApp, closeTestApp, testConfig } from './helpers.js';

/** Session guard and /me routes — SPEC §1.1, §1.3, §1.4, §1.6. */

const config = testConfig();
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a completely different passphrase';
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('/me', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    await Promise.all([
      c.invites.deleteMany({}),
      c.users.deleteMany({}),
      c.sessions.deleteMany({}),
      c.apiTokens.deleteMany({}),
    ]);
  });

  const get = (url: string, token?: string) =>
    app.inject({ method: 'GET', url, ...(token ? { headers: bearer(token) } : {}) });
  const send = (method: 'POST' | 'DELETE', url: string, token?: string, payload?: object) =>
    app.inject({
      method,
      url,
      ...(token ? { headers: bearer(token) } : {}),
      ...(payload ? { payload } : {}),
    });

  interface Login {
    id: string;
    accessToken: string;
    refreshToken: string;
  }

  async function registerUser(username: string, password = PASSWORD): Promise<string> {
    const { code } = await createInvite(app.mongo.db, 48);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { inviteCode: code, username, password },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }
  async function login(username: string, password = PASSWORD) {
    return app.inject({ method: 'POST', url: '/auth/login', payload: { username, password } });
  }
  async function signUp(username = 'alice'): Promise<Login> {
    const id = await registerUser(username);
    const res = await login(username);
    expect(res.statusCode).toBe(200);
    return { id, ...(res.json() as Omit<Login, 'id'>) };
  }

  /** An access token signed with the real secret, with any claim overridden. */
  async function craftToken(
    claims: { sub: string; sid: string },
    opts: { alg?: string; secret?: string; aud?: string; iss?: string; exp?: string | number } = {},
  ) {
    return new SignJWT({ sid: claims.sid })
      .setProtectedHeader({ alg: opts.alg ?? 'HS256', typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(opts.iss ?? ACCESS_TOKEN_ISSUER)
      .setAudience(opts.aud ?? ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m')
      .sign(new TextEncoder().encode(opts.secret ?? config.auth.jwtSecret));
  }

  async function createToken(accessToken: string, body: object = { name: 'bruno', preset: 'llm' }) {
    const res = await send('POST', '/me/api-tokens', accessToken, body);
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; name: string; scopes: string[]; expiresAt: string | null; token: string };
  }

  describe('session guard (§1.1, §1.3)', () => {
    it('GET /me with a valid access token → profile, no secrets', async () => {
      const alice = await signUp();
      const res = await get('/me', alice.accessToken);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id: alice.id, username: 'alice', createdAt: expect.any(String) });
      expect(res.body).not.toContain('passwordHash');
    });

    it.each([
      ['no header', undefined],
      ['an empty token', ''],
      ['garbage', 'not-a-jwt'],
    ])('%s → 401 with the shared error format', async (_name, token) => {
      const res = await app.inject({
        method: 'GET',
        url: '/me',
        ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json()).toMatchObject({ error: 'unauthorized', requestId: expect.any(String) });
    });

    it('another auth scheme → 401', async () => {
      const alice = await signUp();
      const res = await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Basic ${alice.accessToken}` } });
      expect(res.statusCode).toBe(401);
    });

    it('the admin token → 403, and the value is not echoed', async () => {
      const res = await get('/me', config.adminToken);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('forbidden');
      expect(res.body).not.toContain(config.adminToken);
    });

    it('an API token → 401: API tokens never manage API tokens (§1.4)', async () => {
      const alice = await signUp();
      const { token } = await createToken(alice.accessToken, { name: 'llm', preset: 'full' });
      for (const [method, url] of [
        ['GET', '/me'],
        ['GET', '/me/api-tokens'],
        ['POST', '/me/api-tokens'],
        ['POST', `/me/api-tokens/${new ObjectId().toHexString()}/rotate`],
        ['DELETE', `/me/api-tokens/${new ObjectId().toHexString()}`],
        ['POST', '/me/password'],
      ] as const) {
        const res = await app.inject({ method, url, headers: bearer(token) });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
      }
      expect(await c.apiTokens.countDocuments({ userId: new ObjectId(alice.id) })).toBe(1);
    });

    it('a refresh token is not an access token → 401', async () => {
      const alice = await signUp();
      expect((await get('/me', alice.refreshToken)).statusCode).toBe(401);
    });

    describe('forged or malformed JWTs → 401', () => {
      it.each([
        ['signed with another secret', { secret: 'another-secret-another-secret-another-secret' }],
        ['wrong audience', { aud: 'mcpost:api' }],
        ['wrong issuer', { iss: 'someone-else' }],
        ['expired', { exp: Math.floor(Date.now() / 1000) - 60 }],
        ['another algorithm (HS384)', { alg: 'HS384' }],
      ])('%s', async (_name, opts) => {
        const alice = await signUp();
        const [, sid] = [0, (await c.sessions.findOne({ userId: new ObjectId(alice.id) }))!.familyId.toHexString()];
        const token = await craftToken({ sub: alice.id, sid }, opts);
        expect((await get('/me', token)).statusCode).toBe(401);
      });

      it('a valid signature with ids that are not ObjectIds', async () => {
        const token = await craftToken({ sub: 'alice', sid: 'x' });
        expect((await get('/me', token)).statusCode).toBe(401);
      });

      it('an unsigned (alg none) token', async () => {
        const alice = await signUp();
        const family = (await c.sessions.findOne({ userId: new ObjectId(alice.id) }))!.familyId.toHexString();
        const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
          sub: alice.id,
          sid: family,
          iss: ACCESS_TOKEN_ISSUER,
          aud: ACCESS_TOKEN_AUDIENCE,
          exp: Math.floor(Date.now() / 1000) + 300,
        })}.`;
        expect((await get('/me', token)).statusCode).toBe(401);
      });

      it('a validly signed token for a user that does not exist', async () => {
        const token = await craftToken({ sub: new ObjectId().toHexString(), sid: new ObjectId().toHexString() });
        expect((await get('/me', token)).statusCode).toBe(401);
      });

      it("a validly signed token for someone's user id but a family that is not theirs", async () => {
        const alice = await signUp('alice');
        const bob = await signUp('bob');
        const bobFamily = (await c.sessions.findOne({ userId: new ObjectId(bob.id) }))!.familyId.toHexString();
        const token = await craftToken({ sub: alice.id, sid: bobFamily });
        expect((await get('/me', token)).statusCode).toBe(401);
      });
    });

    it('logout ends the access token at once, not after 15 minutes', async () => {
      const alice = await signUp();
      expect((await get('/me', alice.accessToken)).statusCode).toBe(200);
      const out = await send('POST', '/auth/logout', undefined, { refreshToken: alice.refreshToken });
      expect(out.statusCode).toBe(204);
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401);
    });

    it('disabling the user ends the access token at once', async () => {
      const alice = await signUp();
      await c.users.updateOne({ _id: new ObjectId(alice.id) }, { $set: { disabled: true } });
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401);
    });

    it('disabling through the admin API ends it too, and re-enabling does not bring it back', async () => {
      const alice = await signUp();
      const admin = bearer(config.adminToken);
      const off = await app.inject({ method: 'PATCH', url: `/admin/users/${alice.id}`, headers: admin, payload: { disabled: true } });
      expect(off.statusCode).toBe(200);
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401);
      await app.inject({ method: 'PATCH', url: `/admin/users/${alice.id}`, headers: admin, payload: { disabled: false } });
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401); // sessions were revoked
    });

    it('a deleted user → 401', async () => {
      const alice = await signUp();
      await c.users.deleteOne({ _id: new ObjectId(alice.id) });
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401);
    });

    it('survives a refresh (same family), until the refresh token is reused', async () => {
      const alice = await signUp();
      const refreshed = await send('POST', '/auth/refresh', undefined, { refreshToken: alice.refreshToken });
      expect(refreshed.statusCode).toBe(200);
      const next = refreshed.json() as { accessToken: string };
      expect((await get('/me', alice.accessToken)).statusCode).toBe(200);
      expect((await get('/me', next.accessToken)).statusCode).toBe(200);

      // The old refresh token again: theft → every session of the user is revoked.
      const reuse = await send('POST', '/auth/refresh', undefined, { refreshToken: alice.refreshToken });
      expect(reuse.statusCode).toBe(401);
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401);
      expect((await get('/me', next.accessToken)).statusCode).toBe(401);
    });

    it('an expired refresh family ends its access token', async () => {
      const alice = await signUp();
      await c.sessions.updateMany({ userId: new ObjectId(alice.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await get('/me', alice.accessToken)).statusCode).toBe(401);
    });
  });

  describe('POST /me/password (§1.3)', () => {
    it('204: the new password works, the old one does not', async () => {
      const alice = await signUp();
      const res = await send('POST', '/me/password', alice.accessToken, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');

      expect((await login('alice', PASSWORD)).statusCode).toBe(401);
      expect((await login('alice', NEW_PASSWORD)).statusCode).toBe(200);
      const user = await c.users.findOne({ username: 'alice' });
      expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
      expect(user?.passwordHash).not.toContain(NEW_PASSWORD);
    });

    it('revokes every other session; the caller stays logged in', async () => {
      const alice = await signUp();
      const phone = (await login('alice')).json() as { accessToken: string; refreshToken: string };
      const laptop = (await login('alice')).json() as { accessToken: string; refreshToken: string };
      const bob = await signUp('bob');

      const res = await send('POST', '/me/password', alice.accessToken, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(res.statusCode).toBe(204);

      // The caller: access token and refresh token still work.
      expect((await get('/me', alice.accessToken)).statusCode).toBe(200);
      const refreshed = await send('POST', '/auth/refresh', undefined, { refreshToken: alice.refreshToken });
      expect(refreshed.statusCode).toBe(200);
      // Other logins of the same user: access tokens and refresh tokens are dead.
      for (const other of [phone, laptop]) {
        expect((await get('/me', other.accessToken)).statusCode).toBe(401);
        expect((await send('POST', '/auth/refresh', undefined, { refreshToken: other.refreshToken })).statusCode).toBe(401);
      }
      // Another user is untouched.
      expect((await get('/me', bob.accessToken)).statusCode).toBe(200);
    });

    it('does not revoke API tokens', async () => {
      const alice = await signUp();
      const created = await createToken(alice.accessToken);
      await send('POST', '/me/password', alice.accessToken, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      const doc = await c.apiTokens.findOne({ _id: new ObjectId(created.id) });
      expect(doc?.revokedAt).toBeNull();
    });

    it('wrong current password → 401, nothing changes', async () => {
      const alice = await signUp();
      const other = (await login('alice')).json() as { accessToken: string };
      const before = (await c.users.findOne({ username: 'alice' }))!.passwordHash;

      const res = await send('POST', '/me/password', alice.accessToken, { currentPassword: 'not the password', newPassword: NEW_PASSWORD });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('invalid_credentials');
      expect((await c.users.findOne({ username: 'alice' }))!.passwordHash).toBe(before);
      expect((await get('/me', other.accessToken)).statusCode).toBe(200); // no session was revoked
      expect((await login('alice', PASSWORD)).statusCode).toBe(200);
    });

    it.each([
      ['a short new password', { currentPassword: PASSWORD, newPassword: 'short' }],
      ['a very long new password', { currentPassword: PASSWORD, newPassword: 'x'.repeat(257) }],
      ['a missing current password', { newPassword: NEW_PASSWORD }],
      ['an unknown field', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, extra: 1 }],
    ])('%s → 400', async (_name, body) => {
      const alice = await signUp();
      const res = await send('POST', '/me/password', alice.accessToken, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation_failed');
      expect(res.body).not.toContain(PASSWORD);
    });

    it('needs a session', async () => {
      const res = await send('POST', '/me/password', undefined, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(res.statusCode).toBe(401);
    });

    it('is rate-limited after the guard, so guesses with a stolen access token are throttled', async () => {
      const limited = await buildTestApp({ rateLimit: { authMax: 3, adminMax: 1000, mailMax: 1000, window: '1 minute' } });
      await limited.ready();
      try {
        const { code } = await createInvite(limited.mongo.db, 48);
        await limited.inject({ method: 'POST', url: '/auth/register', payload: { inviteCode: code, username: 'alice', password: PASSWORD } });
        const { accessToken } = (await limited.inject({ method: 'POST', url: '/auth/login', payload: { username: 'alice', password: PASSWORD } })).json();
        const guess = () =>
          limited.inject({
            method: 'POST',
            url: '/me/password',
            headers: bearer(accessToken),
            payload: { currentPassword: 'wrong guess', newPassword: NEW_PASSWORD },
          });
        expect((await guess()).statusCode).toBe(401);
        expect((await guess()).statusCode).toBe(401);
        expect((await guess()).statusCode).toBe(401);
        const blocked = await guess();
        expect(blocked.statusCode).toBe(429);
        expect(blocked.json().error).toBe('rate_limited');
        // An unauthenticated request is rejected by the guard and does not use up the budget.
        expect((await limited.inject({ method: 'POST', url: '/me/password' })).statusCode).toBe(401);
      } finally {
        await closeTestApp(limited);
      }
    });
  });

  describe('API tokens (§1.4)', () => {
    describe('POST /me/api-tokens', () => {
      it('201 with the llm preset: value shown once, only its hash stored', async () => {
        const alice = await signUp();
        const res = await send('POST', '/me/api-tokens', alice.accessToken, { name: '  claude  ', preset: 'llm' });
        expect(res.statusCode).toBe(201);
        const body = res.json();
        expect(body).toEqual({
          id: expect.stringMatching(/^[a-f0-9]{24}$/),
          name: 'claude',
          scopes: [...LLM_PRESET],
          sendTo: 'none',
          expiresAt: null,
          token: expect.stringMatching(/^mcp_[A-Za-z0-9_-]{43}$/),
        });
        expect(body.scopes).not.toContain('mail:send');
        expect(body.scopes).not.toContain('mailboxes:write');

        const doc = await c.apiTokens.findOne({ _id: new ObjectId(body.id) });
        expect(doc?.userId.toHexString()).toBe(alice.id);
        expect(doc?.tokenHash).toBe(sha256Hex(body.token));
        expect(doc?.prefix).toBe(body.token.slice(0, 8));
        expect(doc?.revokedAt).toBeNull();
        expect(JSON.stringify(doc)).not.toContain(body.token);
      });

      it('the full preset gives every scope', async () => {
        const alice = await signUp();
        const body = await createToken(alice.accessToken, { name: 'scripts', preset: 'full' });
        expect(body.scopes).toEqual([...SCOPES]);
      });

      it('explicit scopes, duplicates removed, and an expiry', async () => {
        const alice = await signUp();
        const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
        const body = await createToken(alice.accessToken, {
          name: 'reader',
          scopes: ['mail:read', 'mail:read', 'threads:read'],
          expiresAt,
        });
        expect(body.scopes).toEqual(['mail:read', 'threads:read']);
        expect(body.expiresAt).toBe(expiresAt);
      });

      it('two tokens get different values', async () => {
        const alice = await signUp();
        const a = await createToken(alice.accessToken);
        const b = await createToken(alice.accessToken);
        expect(a.token).not.toBe(b.token);
        expect(a.id).not.toBe(b.id);
      });

      it.each([
        ['neither scopes nor preset', { name: 'x' }],
        ['both scopes and preset', { name: 'x', scopes: ['mail:read'], preset: 'llm' }],
        ['empty scopes', { name: 'x', scopes: [] }],
        ['an unknown scope', { name: 'x', scopes: ['mail:everything'] }],
        ['an unknown preset', { name: 'x', preset: 'root' }],
        ['a blank name', { name: '   ', preset: 'llm' }],
        ['a long name', { name: 'n'.repeat(65), preset: 'llm' }],
        ['no name', { preset: 'llm' }],
        ['an expiry in the past', { name: 'x', preset: 'llm', expiresAt: '2020-01-01T00:00:00Z' }],
        ['an expiry that is not a date', { name: 'x', preset: 'llm', expiresAt: 'tomorrow' }],
        ['an unknown field', { name: 'x', preset: 'llm', userId: 'someone-else' }],
      ])('%s → 400, nothing stored', async (_name, body) => {
        const alice = await signUp();
        const res = await send('POST', '/me/api-tokens', alice.accessToken, body);
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe('validation_failed');
        expect(await c.apiTokens.countDocuments({})).toBe(0);
      });
    });

    describe('GET /me/api-tokens', () => {
      it('lists the user’s tokens, never their values or hashes', async () => {
        const alice = await signUp();
        const a = await createToken(alice.accessToken, { name: 'first', preset: 'llm' });
        const b = await createToken(alice.accessToken, { name: 'second', scopes: ['mail:read'] });
        const res = await get('/me/api-tokens', alice.accessToken);
        expect(res.statusCode).toBe(200);
        const { items } = res.json();
        expect(items.map((t: { name: string }) => t.name)).toEqual(['first', 'second']);
        expect(items[0]).toEqual({
          id: a.id,
          name: 'first',
          appHost: null,
          scopes: [...LLM_PRESET],
          sendTo: 'none',
          prefix: a.token.slice(0, 8),
          createdAt: expect.any(String),
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
        });
        expect(res.body).not.toContain(a.token);
        expect(res.body).not.toContain(b.token);
        expect(res.body).not.toContain('tokenHash');
        expect(res.body).not.toContain(sha256Hex(a.token));
      });

      it('is empty for a new user, and shows revoked tokens with their date', async () => {
        const alice = await signUp();
        expect((await get('/me/api-tokens', alice.accessToken)).json()).toEqual({ items: [] });
        const t = await createToken(alice.accessToken);
        await send('DELETE', `/me/api-tokens/${t.id}`, alice.accessToken);
        const { items } = (await get('/me/api-tokens', alice.accessToken)).json();
        expect(items).toHaveLength(1);
        expect(items[0].revokedAt).toEqual(expect.any(String));
      });

      it('never shows another user’s tokens', async () => {
        const alice = await signUp('alice');
        const bob = await signUp('bob');
        await createToken(alice.accessToken, { name: 'alices', preset: 'llm' });
        expect((await get('/me/api-tokens', bob.accessToken)).json()).toEqual({ items: [] });
      });
    });

    describe('POST /me/api-tokens/:id/rotate', () => {
      it('200: a new value; the old one stops working at once', async () => {
        const alice = await signUp();
        const created = await createToken(alice.accessToken, { name: 'x', scopes: ['mail:read'] });
        await c.apiTokens.updateOne({ _id: new ObjectId(created.id) }, { $set: { lastUsedAt: new Date() } });

        const res = await send('POST', `/me/api-tokens/${created.id}/rotate`, alice.accessToken);
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body).toEqual({ id: created.id, token: expect.stringMatching(/^mcp_/) });
        expect(body.token).not.toBe(created.token);

        const doc = await c.apiTokens.findOne({ _id: new ObjectId(created.id) });
        expect(doc?.tokenHash).toBe(sha256Hex(body.token));
        expect(await c.apiTokens.countDocuments({ tokenHash: sha256Hex(created.token) })).toBe(0);
        expect(doc?.prefix).toBe(body.token.slice(0, 8));
        expect(doc?.lastUsedAt).toBeNull();
        expect(doc?.scopes).toEqual(['mail:read']);
        expect(doc?.name).toBe('x');
      });

      it('another user’s token → 404 and it is left alone', async () => {
        const alice = await signUp('alice');
        const bob = await signUp('bob');
        const t = await createToken(alice.accessToken);
        const res = await send('POST', `/me/api-tokens/${t.id}/rotate`, bob.accessToken);
        expect(res.statusCode).toBe(404);
        expect(res.json().error).toBe('not_found');
        expect((await c.apiTokens.findOne({ _id: new ObjectId(t.id) }))?.tokenHash).toBe(sha256Hex(t.token));
      });

      it('unknown id → 404; malformed id → 400', async () => {
        const alice = await signUp();
        expect((await send('POST', `/me/api-tokens/${new ObjectId().toHexString()}/rotate`, alice.accessToken)).statusCode).toBe(404);
        expect((await send('POST', '/me/api-tokens/tok1/rotate', alice.accessToken)).statusCode).toBe(400);
      });

      it('a revoked token is not brought back → 404', async () => {
        const alice = await signUp();
        const t = await createToken(alice.accessToken);
        await send('DELETE', `/me/api-tokens/${t.id}`, alice.accessToken);
        const res = await send('POST', `/me/api-tokens/${t.id}/rotate`, alice.accessToken);
        expect(res.statusCode).toBe(404);
        const doc = await c.apiTokens.findOne({ _id: new ObjectId(t.id) });
        expect(doc?.revokedAt).toBeInstanceOf(Date);
        expect(doc?.tokenHash).toBe(sha256Hex(t.token));
      });

      it('an expired token → 404', async () => {
        const alice = await signUp();
        const t = await createToken(alice.accessToken);
        await c.apiTokens.updateOne({ _id: new ObjectId(t.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        expect((await send('POST', `/me/api-tokens/${t.id}/rotate`, alice.accessToken)).statusCode).toBe(404);
      });

      it('two rotations racing: both answer, and only the last value is stored', async () => {
        const alice = await signUp();
        const t = await createToken(alice.accessToken);
        const [a, b] = await Promise.all([
          send('POST', `/me/api-tokens/${t.id}/rotate`, alice.accessToken),
          send('POST', `/me/api-tokens/${t.id}/rotate`, alice.accessToken),
        ]);
        expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
        const stored = (await c.apiTokens.findOne({ _id: new ObjectId(t.id) }))!.tokenHash;
        const matching = [a.json().token, b.json().token].filter((v) => sha256Hex(v) === stored);
        expect(matching).toHaveLength(1);
      });
    });

    describe('DELETE /me/api-tokens/:id', () => {
      it('204: revoked, and the document is kept', async () => {
        const alice = await signUp();
        const t = await createToken(alice.accessToken);
        const res = await send('DELETE', `/me/api-tokens/${t.id}`, alice.accessToken);
        expect(res.statusCode).toBe(204);
        expect((await c.apiTokens.findOne({ _id: new ObjectId(t.id) }))?.revokedAt).toBeInstanceOf(Date);
      });

      it('204 again for an already revoked token, and the first date is kept', async () => {
        const alice = await signUp();
        const t = await createToken(alice.accessToken);
        await send('DELETE', `/me/api-tokens/${t.id}`, alice.accessToken);
        const first = (await c.apiTokens.findOne({ _id: new ObjectId(t.id) }))!.revokedAt;
        const res = await send('DELETE', `/me/api-tokens/${t.id}`, alice.accessToken);
        expect(res.statusCode).toBe(204);
        expect((await c.apiTokens.findOne({ _id: new ObjectId(t.id) }))!.revokedAt).toEqual(first);
      });

      it('another user’s token → 404 and it is not revoked (never 403)', async () => {
        const alice = await signUp('alice');
        const bob = await signUp('bob');
        const t = await createToken(alice.accessToken);
        const res = await send('DELETE', `/me/api-tokens/${t.id}`, bob.accessToken);
        expect(res.statusCode).toBe(404);
        expect((await c.apiTokens.findOne({ _id: new ObjectId(t.id) }))?.revokedAt).toBeNull();
      });

      it('unknown id → 404; malformed id → 400', async () => {
        const alice = await signUp();
        expect((await send('DELETE', `/me/api-tokens/${new ObjectId().toHexString()}`, alice.accessToken)).statusCode).toBe(404);
        expect((await send('DELETE', '/me/api-tokens/nope', alice.accessToken)).statusCode).toBe(400);
      });
    });

    it('every token route needs a session', async () => {
      const id = new ObjectId().toHexString();
      for (const [method, url] of [
        ['GET', '/me/api-tokens'],
        ['POST', '/me/api-tokens'],
        ['POST', `/me/api-tokens/${id}/rotate`],
        ['DELETE', `/me/api-tokens/${id}`],
      ] as const) {
        expect((await app.inject({ method, url })).statusCode, `${method} ${url}`).toBe(401);
      }
    });
  });
});
