import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { collections, type ApiTokenDoc, type InviteDoc, type SessionDoc, type UserDoc } from '../src/db/collections.js';
import { sha256Hex } from '../src/lib/tokens.js';
import { buildTestApp, closeTestApp, testConfig } from './helpers.js';

/** Admin routes — SPEC §1.1, §1.2, §1.6 — with the real admin token guard. */

const ADMIN_TOKEN = testConfig().adminToken;
const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };

describe('admin routes', () => {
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

  /** A user shaped like the documents step 2's registration will write. */
  async function insertUser(username: string, disabled = false): Promise<UserDoc> {
    const doc: UserDoc = {
      _id: new ObjectId(),
      username,
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$fake$fake',
      disabled,
      createdAt: new Date(),
    };
    await c.users.insertOne(doc);
    return doc;
  }

  function apiTokenFor(userId: ObjectId, revokedAt: Date | null = null): ApiTokenDoc {
    const _id = new ObjectId();
    return {
      _id,
      userId,
      name: 'test',
      tokenHash: sha256Hex(_id.toHexString()),
      prefix: 'mcp_test',
      scopes: ['mail:read'],
      createdAt: new Date(),
      expiresAt: null,
      lastUsedAt: null,
      revokedAt,
    };
  }

  function sessionFor(userId: ObjectId): SessionDoc {
    return {
      _id: new ObjectId(),
      userId,
      familyId: new ObjectId(),
      refreshHash: sha256Hex(new ObjectId().toHexString()),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      rotatedAt: null,
      revokedAt: null,
    };
  }

  async function insertInvite(overrides: Partial<InviteDoc> = {}): Promise<InviteDoc> {
    const now = new Date();
    const doc: InviteDoc = {
      _id: new ObjectId(),
      codeHash: sha256Hex(`inv_${new ObjectId().toHexString()}`),
      createdAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      usedAt: null,
      usedBy: null,
      revokedAt: null,
      ...overrides,
    };
    await c.invites.insertOne(doc);
    return doc;
  }

  describe('admin token guard (§1.1)', () => {
    it.each([
      ['no header', undefined],
      ['empty bearer (unset Bruno secret)', 'Bearer '],
      ['other scheme', `Basic ${ADMIN_TOKEN}`],
      ['wrong token, same length', `Bearer ${'x'.repeat(ADMIN_TOKEN.length)}`],
      ['wrong token, other length', 'Bearer short'],
      ['an API token', 'Bearer mcp_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['the token plus extra', `Bearer ${ADMIN_TOKEN}x`],
    ])('%s → 401', async (_label, header) => {
      const res = await app.inject({
        method: 'GET',
        url: '/admin/invites',
        headers: header === undefined ? {} : { authorization: header },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json()).toMatchObject({ error: 'unauthorized', requestId: expect.any(String) });
      if (header) expect(res.body).not.toContain(header.replace(/^\S+ /, '') || '§');
    });

    it('correct token → allowed', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/invites', headers: auth });
      expect(res.statusCode).toBe(200);
    });

    it('scheme is case-insensitive', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/admin/invites',
        headers: { authorization: `bearer ${ADMIN_TOKEN}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('rejects before touching the body (no 400 leak without a token)', async () => {
      const res = await app.inject({ method: 'PATCH', url: '/admin/users/not-an-id', payload: {} });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /admin/invites', () => {
    it('201 with a one-time code; only its hash is stored', async () => {
      const before = Date.now();
      const res = await app.inject({ method: 'POST', url: '/admin/invites', headers: auth, payload: {} });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(Object.keys(body).sort()).toEqual(['code', 'expiresAt', 'id']);
      expect(body.code).toMatch(/^inv_[A-Za-z0-9_-]{43}$/);
      const expires = Date.parse(body.expiresAt);
      expect(expires - before).toBeGreaterThanOrEqual(48 * 3_600_000 - 1000);
      expect(expires - before).toBeLessThanOrEqual(48 * 3_600_000 + 5000);

      const doc = await c.invites.findOne({ _id: new ObjectId(body.id) });
      expect(doc?.codeHash).toBe(sha256Hex(body.code));
      expect(JSON.stringify(doc)).not.toContain(body.code);
    });

    it('works with no body at all', async () => {
      const res = await app.inject({ method: 'POST', url: '/admin/invites', headers: auth });
      expect(res.statusCode).toBe(201);
    });

    it('honours expiresInHours', async () => {
      const before = Date.now();
      const res = await app.inject({
        method: 'POST',
        url: '/admin/invites',
        headers: auth,
        payload: { expiresInHours: 1 },
      });
      expect(res.statusCode).toBe(201);
      expect(Date.parse(res.json().expiresAt) - before).toBeLessThanOrEqual(3_600_000 + 5000);
    });

    it.each([[0], [721], [1.5], ['48']])('expiresInHours=%s → 400', async (value) => {
      const res = await app.inject({
        method: 'POST',
        url: '/admin/invites',
        headers: auth,
        payload: { expiresInHours: value },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation_failed');
    });

    it('unknown fields → 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/admin/invites',
        headers: auth,
        payload: { expiresInHours: 2, code: 'inv_chosen' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('two invites get different codes', async () => {
      const a = await app.inject({ method: 'POST', url: '/admin/invites', headers: auth });
      const b = await app.inject({ method: 'POST', url: '/admin/invites', headers: auth });
      expect(a.json().code).not.toBe(b.json().code);
    });
  });

  describe('GET /admin/invites', () => {
    it('lists invites newest first with derived status, never codes or hashes', async () => {
      const created = await app.inject({ method: 'POST', url: '/admin/invites', headers: auth });
      const { code } = created.json();
      const past = new Date(Date.now() - 3_600_000);
      const user = await insertUser('alice');
      await insertInvite({ createdAt: new Date(Date.now() - 4000), expiresAt: past });
      await insertInvite({ createdAt: new Date(Date.now() - 3000), usedAt: past, usedBy: user._id, expiresAt: past });
      await insertInvite({ createdAt: new Date(Date.now() - 2000), revokedAt: past, usedAt: past });

      const res = await app.inject({ method: 'GET', url: '/admin/invites', headers: auth });
      expect(res.statusCode).toBe(200);
      const { items } = res.json();
      expect(items.map((i: { status: string }) => i.status)).toEqual(['open', 'revoked', 'used', 'expired']);
      expect(items[2].usedBy).toBe(user._id.toHexString());
      expect(Object.keys(items[0]).sort()).toEqual(
        ['createdAt', 'expiresAt', 'id', 'revokedAt', 'status', 'usedAt', 'usedBy'],
      );
      expect(res.body).not.toContain(code);
      expect(res.body).not.toContain('codeHash');
      expect(res.body).not.toContain(sha256Hex(code));
    });
  });

  describe('DELETE /admin/invites/:id', () => {
    it('revokes an open invite (204), idempotently', async () => {
      const invite = await insertInvite();
      const url = `/admin/invites/${invite._id.toHexString()}`;
      const first = await app.inject({ method: 'DELETE', url, headers: auth });
      expect(first.statusCode).toBe(204);
      expect(first.body).toBe('');
      const doc = await c.invites.findOne({ _id: invite._id });
      expect(doc?.revokedAt).toBeInstanceOf(Date);

      const again = await app.inject({ method: 'DELETE', url, headers: auth });
      expect(again.statusCode).toBe(204);
    });

    it('used invite → 409 and stays used', async () => {
      const invite = await insertInvite({ usedAt: new Date(), usedBy: new ObjectId() });
      const res = await app.inject({
        method: 'DELETE',
        url: `/admin/invites/${invite._id.toHexString()}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('conflict');
      expect((await c.invites.findOne({ _id: invite._id }))?.revokedAt).toBeNull();
    });

    it('unknown id → 404', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/admin/invites/${new ObjectId().toHexString()}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('not_found');
    });

    it('malformed id → 400', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/admin/invites/inv1', headers: auth });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation_failed');
    });
  });

  describe('GET /admin/users', () => {
    it('empty list before anyone registers', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/users', headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [] });
    });

    it('lists users oldest first, never password hashes', async () => {
      const alice = await insertUser('alice');
      await new Promise((r) => setTimeout(r, 5));
      await insertUser('bob', true);
      const res = await app.inject({ method: 'GET', url: '/admin/users', headers: auth });
      expect(res.statusCode).toBe(200);
      const { items } = res.json();
      expect(items).toEqual([
        { id: alice._id.toHexString(), username: 'alice', disabled: false, createdAt: alice.createdAt.toISOString() },
        expect.objectContaining({ username: 'bob', disabled: true }),
      ]);
      expect(res.body).not.toContain('passwordHash');
      expect(res.body).not.toContain('argon2');
    });
  });

  describe('PATCH /admin/users/:id', () => {
    it('disabling revokes only that user\'s sessions and API tokens', async () => {
      const alice = await insertUser('alice');
      const bob = await insertUser('bob');
      await c.sessions.insertMany([sessionFor(alice._id), sessionFor(bob._id)]);
      await c.apiTokens.insertMany([
        apiTokenFor(alice._id),
        apiTokenFor(bob._id),
      ]);

      const res = await app.inject({
        method: 'PATCH',
        url: `/admin/users/${alice._id.toHexString()}`,
        headers: auth,
        payload: { disabled: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        id: alice._id.toHexString(),
        username: 'alice',
        disabled: true,
        createdAt: alice.createdAt.toISOString(),
      });

      expect(await c.sessions.countDocuments({ userId: alice._id, revokedAt: null })).toBe(0);
      expect(await c.apiTokens.countDocuments({ userId: alice._id, revokedAt: null })).toBe(0);
      expect(await c.sessions.countDocuments({ userId: bob._id, revokedAt: null })).toBe(1);
      expect(await c.apiTokens.countDocuments({ userId: bob._id, revokedAt: null })).toBe(1);
    });

    it('re-enabling sets disabled=false and does not restore revoked credentials', async () => {
      const alice = await insertUser('alice', true);
      await c.apiTokens.insertOne(apiTokenFor(alice._id, new Date()));
      const res = await app.inject({
        method: 'PATCH',
        url: `/admin/users/${alice._id.toHexString()}`,
        headers: auth,
        payload: { disabled: false },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().disabled).toBe(false);
      expect(await c.apiTokens.countDocuments({ userId: alice._id, revokedAt: null })).toBe(0);
    });

    it('unknown id → 404', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: `/admin/users/${new ObjectId().toHexString()}`,
        headers: auth,
        payload: { disabled: true },
      });
      expect(res.statusCode).toBe(404);
    });

    it.each([[{}], [{ disabled: 'yes' }], [{ disabled: true, username: 'x' }]])('body %j → 400', async (payload) => {
      const alice = await insertUser('alice');
      const res = await app.inject({
        method: 'PATCH',
        url: `/admin/users/${alice._id.toHexString()}`,
        headers: auth,
        payload,
      });
      expect(res.statusCode).toBe(400);
    });

    it('malformed id → 400', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/admin/users/usr1',
        headers: auth,
        payload: { disabled: true },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('indexes', () => {
    it('usernames and invite code hashes are unique', async () => {
      await insertUser('alice');
      await expect(insertUser('alice')).rejects.toMatchObject({ code: 11000 });
      const invite = await insertInvite();
      await expect(insertInvite({ codeHash: invite.codeHash })).rejects.toMatchObject({ code: 11000 });
    });
  });
});
