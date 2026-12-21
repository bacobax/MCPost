import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { jwtVerify } from 'jose';
import { ObjectId } from 'mongodb';
import { collections } from '../src/db/collections.js';
import { sha256Hex } from '../src/lib/tokens.js';
import { createInvite } from '../src/repositories/invites.js';
import { ACCESS_TOKEN_AUDIENCE, ACCESS_TOKEN_ISSUER } from '../src/services/auth.js';
import { buildTestApp, closeTestApp, testConfig } from './helpers.js';

/** Auth routes — SPEC §1.2, §1.3. */

const config = testConfig();
const PASSWORD = 'correct horse battery staple';
const adminAuth = { authorization: `Bearer ${config.adminToken}` };

describe('auth routes', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    await Promise.all([c.invites.deleteMany({}), c.users.deleteMany({}), c.sessions.deleteMany({})]);
  });

  const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
  const newInvite = async (hours = 48) => (await createInvite(app.mongo.db, hours)).code;

  async function register(username = 'alice', password = PASSWORD) {
    return post('/auth/register', { inviteCode: await newInvite(), username, password });
  }
  async function login(username = 'alice', password = PASSWORD) {
    return post('/auth/login', { username, password });
  }
  async function registerAndLogin(username = 'alice') {
    expect((await register(username)).statusCode).toBe(201);
    const res = await login(username);
    expect(res.statusCode).toBe(200);
    return res.json() as { accessToken: string; refreshToken: string; expiresIn: number };
  }

  describe('POST /auth/register (§1.2)', () => {
    it('201: creates the user, stores only an argon2id hash, uses up the invite', async () => {
      const code = await newInvite();
      const res = await post('/auth/register', { inviteCode: code, username: '  Alice.Smith ', password: PASSWORD });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body).toEqual({ id: expect.stringMatching(/^[a-f0-9]{24}$/), username: 'alice.smith', createdAt: expect.any(String) });
      expect(res.body).not.toContain('passwordHash');

      const user = await c.users.findOne({ _id: new ObjectId(body.id) });
      expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
      expect(user?.passwordHash).not.toContain(PASSWORD);
      expect(user?.disabled).toBe(false);

      const invite = await c.invites.findOne({ codeHash: sha256Hex(code) });
      expect(invite?.usedBy?.toHexString()).toBe(body.id);
      expect(invite?.usedAt).toBeInstanceOf(Date);
    });

    it('the same invite works only once', async () => {
      const code = await newInvite();
      expect((await post('/auth/register', { inviteCode: code, username: 'alice', password: PASSWORD })).statusCode).toBe(201);
      const again = await post('/auth/register', { inviteCode: code, username: 'bob', password: PASSWORD });
      expect(again.statusCode).toBe(400);
      expect(again.json().error).toBe('invalid_invite');
    });

    it('two registrations racing on one invite: exactly one succeeds', async () => {
      const code = await newInvite();
      const results = await Promise.all(
        ['alice', 'bob', 'carol', 'dave'].map((username) =>
          post('/auth/register', { inviteCode: code, username, password: PASSWORD }),
        ),
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 400, 400, 400]);
      expect(await c.users.countDocuments()).toBe(1);
    });

    it.each([
      ['unknown', async () => 'inv_does-not-exist'],
      ['revoked', async () => {
        const code = await newInvite();
        await c.invites.updateOne({ codeHash: sha256Hex(code) }, { $set: { revokedAt: new Date() } });
        return code;
      }],
      ['expired', async () => {
        const code = await newInvite();
        await c.invites.updateOne({ codeHash: sha256Hex(code) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        return code;
      }],
    ])('%s invite → 400 invalid_invite', async (_label, makeCode) => {
      const res = await post('/auth/register', { inviteCode: await makeCode(), username: 'alice', password: PASSWORD });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_invite');
      expect(await c.users.countDocuments()).toBe(0);
    });

    it('username taken (case-insensitive) → 409, and the invite stays usable', async () => {
      expect((await register('alice')).statusCode).toBe(201);
      const code = await newInvite();
      const res = await post('/auth/register', { inviteCode: code, username: 'ALICE', password: PASSWORD });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('username_taken');

      const invite = await c.invites.findOne({ codeHash: sha256Hex(code) });
      expect(invite?.usedAt).toBeNull();
      expect(invite?.usedBy).toBeNull();
      expect((await post('/auth/register', { inviteCode: code, username: 'bob', password: PASSWORD })).statusCode).toBe(201);
    });

    it.each([
      ['username too short', { username: 'al' }],
      ['username too long', { username: 'a'.repeat(33) }],
      ['username with a space', { username: 'al ice' }],
      ['username with @', { username: 'alice@x' }],
      ['password too short', { password: 'x'.repeat(11) }],
      ['password too long', { password: 'x'.repeat(257) }],
      ['unknown field', { admin: true }],
    ])('%s → 400 validation_failed', async (_label, override) => {
      const res = await post('/auth/register', {
        inviteCode: await newInvite(),
        username: 'alice',
        password: PASSWORD,
        ...override,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation_failed');
    });
  });

  describe('POST /auth/login (§1.3)', () => {
    it('200: a signed access token and a refresh token stored only as a hash', async () => {
      const reg = await register('alice');
      const res = await login('ALICE');
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Object.keys(body).sort()).toEqual(['accessToken', 'expiresIn', 'refreshToken']);
      expect(body.expiresIn).toBe(900);
      expect(body.refreshToken).toMatch(/^rt_[A-Za-z0-9_-]{43}$/);

      const { payload, protectedHeader } = await jwtVerify(
        body.accessToken,
        new TextEncoder().encode(config.auth.jwtSecret),
        { issuer: ACCESS_TOKEN_ISSUER, audience: ACCESS_TOKEN_AUDIENCE },
      );
      expect(protectedHeader.alg).toBe('HS256');
      expect(payload.sub).toBe(reg.json().id);
      expect(payload.exp! - payload.iat!).toBe(900);
      expect(payload.sid).toMatch(/^[a-f0-9]{24}$/);

      const session = await c.sessions.findOne({ refreshHash: sha256Hex(body.refreshToken) });
      expect(session?.familyId.toHexString()).toBe(payload.sid);
      expect(JSON.stringify(session)).not.toContain(body.refreshToken);
    });

    it('wrong password and unknown user give the same 401', async () => {
      await register('alice');
      const wrong = await login('alice', 'not the password at all');
      const unknown = await login('nobody', PASSWORD);
      for (const res of [wrong, unknown]) {
        expect(res.statusCode).toBe(401);
        const { requestId: _ignored, ...rest } = res.json();
        expect(rest).toEqual({ error: 'invalid_credentials', message: 'Invalid username or password' });
      }
      expect(await c.sessions.countDocuments()).toBe(0);
    });

    it('disabled user: 403 with the right password, 401 with a wrong one', async () => {
      const id = (await register('alice')).json().id;
      await app.inject({ method: 'PATCH', url: `/admin/users/${id}`, headers: adminAuth, payload: { disabled: true } });
      expect((await login('alice')).statusCode).toBe(403);
      expect((await login('alice')).json().error).toBe('account_disabled');
      expect((await login('alice', 'wrong password!!')).statusCode).toBe(401);
    });

    it('each login starts its own session family', async () => {
      await register('alice');
      const a = (await login()).json();
      const b = (await login()).json();
      const fa = await c.sessions.findOne({ refreshHash: sha256Hex(a.refreshToken) });
      const fb = await c.sessions.findOne({ refreshHash: sha256Hex(b.refreshToken) });
      expect(fa?.familyId.equals(fb!.familyId)).toBe(false);
    });

    it('missing fields → 400', async () => {
      expect((await post('/auth/login', { username: 'alice' })).statusCode).toBe(400);
    });
  });

  describe('POST /auth/refresh (§1.3)', () => {
    it('rotates: new tokens in the same family; the old refresh token stops working', async () => {
      const first = await registerAndLogin();
      const res = await post('/auth/refresh', { refreshToken: first.refreshToken });
      expect(res.statusCode).toBe(200);
      const second = res.json();
      expect(second.refreshToken).not.toBe(first.refreshToken);
      const old = await c.sessions.findOne({ refreshHash: sha256Hex(first.refreshToken) });
      const next = await c.sessions.findOne({ refreshHash: sha256Hex(second.refreshToken) });
      expect(old?.rotatedAt).toBeInstanceOf(Date);
      expect(next?.familyId.equals(old!.familyId)).toBe(true);

      const third = await post('/auth/refresh', { refreshToken: second.refreshToken });
      expect(third.statusCode).toBe(200);
    });

    it('reusing a rotated token revokes every session of the user', async () => {
      const a = await registerAndLogin();
      const otherDevice = (await login()).json();
      const rotated = (await post('/auth/refresh', { refreshToken: a.refreshToken })).json();

      const reuse = await post('/auth/refresh', { refreshToken: a.refreshToken });
      expect(reuse.statusCode).toBe(401);
      expect(reuse.json().error).toBe('invalid_refresh_token');

      // Both the attacker's/legitimate new token and the other device are logged out.
      expect((await post('/auth/refresh', { refreshToken: rotated.refreshToken })).statusCode).toBe(401);
      expect((await post('/auth/refresh', { refreshToken: otherDevice.refreshToken })).statusCode).toBe(401);
      expect(await c.sessions.countDocuments({ revokedAt: null })).toBe(0);
    });

    it('refreshes racing with one token: at most one gets tokens, and none of them survive', async () => {
      for (let round = 0; round < 5; round++) {
        await c.users.deleteMany({});
        const { refreshToken } = await registerAndLogin(`racer${round}`);
        const results = await Promise.all(
          Array.from({ length: 3 }, () => post('/auth/refresh', { refreshToken })),
        );
        const winners = results.filter((r) => r.statusCode === 200);
        expect(results.every((r) => r.statusCode === 200 || r.statusCode === 401)).toBe(true);
        expect(winners.length).toBeLessThanOrEqual(1);
        for (const w of winners) {
          expect((await post('/auth/refresh', { refreshToken: w.json().refreshToken })).statusCode).toBe(401);
        }
        expect(await c.sessions.countDocuments({ revokedAt: null })).toBe(0);
      }
    });

    it('unknown token → 401', async () => {
      const res = await post('/auth/refresh', { refreshToken: 'rt_unknown' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('invalid_refresh_token');
    });

    it('expired token → 401', async () => {
      const { refreshToken } = await registerAndLogin();
      await c.sessions.updateOne({ refreshHash: sha256Hex(refreshToken) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await post('/auth/refresh', { refreshToken })).statusCode).toBe(401);
    });

    it('after the admin disables the user → 401', async () => {
      const { refreshToken } = await registerAndLogin();
      const user = await c.users.findOne({ username: 'alice' });
      await app.inject({
        method: 'PATCH',
        url: `/admin/users/${user!._id.toHexString()}`,
        headers: adminAuth,
        payload: { disabled: true },
      });
      expect((await post('/auth/refresh', { refreshToken })).statusCode).toBe(401);
    });

    it('a disabled user whose session somehow survived still cannot refresh', async () => {
      const { refreshToken } = await registerAndLogin();
      await c.users.updateOne({ username: 'alice' }, { $set: { disabled: true } }); // no revocation
      expect((await post('/auth/refresh', { refreshToken })).statusCode).toBe(401);
      expect(await c.sessions.countDocuments({ revokedAt: null })).toBe(0);
    });
  });

  describe('POST /auth/logout (§1.3)', () => {
    it('204: revokes that session family only', async () => {
      const a = await registerAndLogin();
      const other = (await login()).json();
      const res = await post('/auth/logout', { refreshToken: a.refreshToken });
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect((await post('/auth/refresh', { refreshToken: a.refreshToken })).statusCode).toBe(401);
      expect((await post('/auth/refresh', { refreshToken: other.refreshToken })).statusCode).toBe(200);
    });

    it('logging out with a rotated token ends the whole family, including the newer token', async () => {
      const a = await registerAndLogin();
      const next = (await post('/auth/refresh', { refreshToken: a.refreshToken })).json();
      expect((await post('/auth/logout', { refreshToken: a.refreshToken })).statusCode).toBe(204);
      expect((await post('/auth/refresh', { refreshToken: next.refreshToken })).statusCode).toBe(401);
    });

    it('unknown token → still 204', async () => {
      expect((await post('/auth/logout', { refreshToken: 'rt_unknown' })).statusCode).toBe(204);
    });

    it('missing body → 400', async () => {
      expect((await post('/auth/logout')).statusCode).toBe(400);
    });
  });
});
