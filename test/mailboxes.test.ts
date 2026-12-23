import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { LLM_PRESET } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { AppError } from '../src/lib/errors.js';
import { decryptSecret } from '../src/lib/crypto.js';
import type { MailVerifier, MailVerifyInput } from '../src/services/mail-verify.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser, testConfig } from './helpers.js';

/** Mailboxes — SPEC §2, §3. The IMAP/SMTP login test is replaced by a fake: no socket is opened. */

const config = testConfig();
const GMAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';
const ARUBA_PASSWORD = 'aruba pass 123';

describe('mailboxes', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  const calls: MailVerifyInput[] = [];
  /** What the fake verifier does next. */
  let verifyBehaviour: (input: MailVerifyInput) => Promise<void> = async () => {};
  const verifier: MailVerifier = async (input) => {
    calls.push(input);
    await verifyBehaviour(input);
  };

  beforeAll(async () => {
    app = await buildTestApp({}, { mailVerifier: verifier });
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    calls.length = 0;
    verifyBehaviour = async () => {};
    await Promise.all([c.users.deleteMany({}), c.apiTokens.deleteMany({}), c.mailboxes.deleteMany({})]);
  });

  async function user(name: string, scopes: Parameters<typeof seedApiToken>[2] = ['mail:read', 'mailboxes:write']) {
    const userId = await seedUser(app, name);
    const { token } = await seedApiToken(app, userId, scopes);
    return { userId, headers: bearer(token) };
  }
  const register = (headers: Record<string, string>, payload: object) =>
    app.inject({ method: 'POST', url: '/mailboxes', headers, payload });

  describe('POST /mailboxes — every provider can be set', () => {
    it('Gmail: 201, tests the login at Gmail’s hosts, stores the password only encrypted', async () => {
      const alice = await user('alice');
      const res = await register(alice.headers, {
        provider: 'gmail',
        address: '  Alice@Gmail.com ',
        appPassword: GMAIL_APP_PASSWORD,
        label: 'Personal',
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body).toEqual({
        id: expect.stringMatching(/^[a-f0-9]{24}$/),
        provider: 'gmail',
        address: 'alice@gmail.com',
        label: 'Personal',
        createdAt: expect.any(String),
        watching: false,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        address: 'alice@gmail.com',
        password: 'abcdefghijklmnop', // the spaces Google shows are dropped
        provider: {
          id: 'gmail',
          imap: { host: 'imap.gmail.com', port: 993, secure: true },
          smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
        },
      });

      const doc = await c.mailboxes.findOne({ _id: new ObjectId(body.id) });
      expect(doc?.userId.toHexString()).toBe(alice.userId.toHexString());
      expect(doc?.credEnc).toMatch(/^v1\./);
      const aad = `mailbox:${alice.userId.toHexString()}:${body.id}`;
      expect(decryptSecret(config.credentialsKey, doc!.credEnc, aad)).toBe('abcdefghijklmnop');
      expect(JSON.stringify(doc)).not.toContain('abcdefghijklmnop');
      expect(res.body).not.toContain('abcd');
      expect(res.body).not.toContain('credEnc');
    });

    it('Aruba: 201, tests the login at Aruba’s hosts, keeps the password exactly as typed', async () => {
      const alice = await user('alice');
      const res = await register(alice.headers, {
        provider: 'aruba',
        address: 'info@mydomain.it',
        appPassword: ARUBA_PASSWORD,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ provider: 'aruba', address: 'info@mydomain.it', label: null });

      expect(calls[0]).toMatchObject({
        address: 'info@mydomain.it',
        password: ARUBA_PASSWORD,
        provider: {
          id: 'aruba',
          imap: { host: 'imaps.aruba.it', port: 993, secure: true },
          smtp: { host: 'smtps.aruba.it', port: 465, secure: true },
        },
      });
      const doc = await c.mailboxes.findOne({ _id: new ObjectId(res.json().id) });
      expect(decryptSecret(config.credentialsKey, doc!.credEnc, `mailbox:${alice.userId.toHexString()}:${res.json().id}`)).toBe(ARUBA_PASSWORD);
    });

    it('iCloud: 201, tests the login at Apple’s hosts, keeps the hyphens of the app-specific password', async () => {
      const alice = await user('alice');
      const res = await register(alice.headers, { provider: 'icloud', address: 'Alice@iCloud.com', appPassword: ' abcd-efgh-ijkl-mnop ' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ provider: 'icloud', address: 'alice@icloud.com' });
      expect(calls[0]).toMatchObject({
        address: 'alice@icloud.com',
        password: 'abcd-efgh-ijkl-mnop',
        provider: {
          id: 'icloud',
          imap: { host: 'imap.mail.me.com', port: 993, secure: true },
          smtp: { host: 'smtp.mail.me.com', port: 587, secure: false, requireTLS: true },
        },
      });
    });

    it('one user can hold a Gmail and an Aruba mailbox at the same time', async () => {
      const alice = await user('alice');
      expect((await register(alice.headers, { provider: 'gmail', address: 'a@gmail.com', appPassword: GMAIL_APP_PASSWORD })).statusCode).toBe(201);
      expect((await register(alice.headers, { provider: 'aruba', address: 'a@aruba-domain.it', appPassword: ARUBA_PASSWORD })).statusCode).toBe(201);
      const list = await app.inject({ method: 'GET', url: '/mailboxes', headers: alice.headers });
      expect(list.json().items.map((m: { provider: string }) => m.provider)).toEqual(['gmail', 'aruba']);
    });

    it('the address is not checked against the provider (Google Workspace, custom Aruba domains)', async () => {
      const alice = await user('alice');
      expect((await register(alice.headers, { provider: 'gmail', address: 'me@my-company.com', appPassword: 'x' })).statusCode).toBe(201);
      expect((await register(alice.headers, { provider: 'aruba', address: 'me@gmail.com', appPassword: 'x' })).statusCode).toBe(201);
    });

    it.each([
      ['tiscali (planned, not available yet)', { provider: 'tiscali' }],
      ['an unknown provider', { provider: 'yahoo' }],
      ['no provider', { provider: undefined }],
      ['a malformed address', { address: 'not-an-address' }],
      ['no address', { address: undefined }],
      ['an empty app password', { appPassword: '' }],
      ['no app password', { appPassword: undefined }],
      ['a very long app password', { appPassword: 'p'.repeat(257) }],
      ['a blank label', { label: '   ' }],
      ['a long label', { label: 'l'.repeat(65) }],
      ['an IMAP host in the body (hosts are fixed)', { imapHost: 'evil.example.com' }],
      ['an SMTP host in the body', { smtp: { host: 'evil.example.com', port: 25 } }],
      ['a user id in the body', { userId: new ObjectId().toHexString() }],
    ])('%s → 400, no login attempt, nothing stored', async (_name, patch) => {
      const alice = await user('alice');
      const body = { provider: 'gmail', address: 'a@gmail.com', appPassword: 'secret-pass', ...patch };
      const res = await register(alice.headers, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation_failed');
      expect(res.body).not.toContain('secret-pass');
      expect(calls).toHaveLength(0);
      expect(await c.mailboxes.countDocuments({})).toBe(0);
    });

    describe('when the provider says no', () => {
      it('IMAP or SMTP login refused → 422 mailbox_login_failed; nothing is stored; the password is not echoed', async () => {
        const alice = await user('alice');
        for (const protocol of ['imap', 'smtp'] as const) {
          verifyBehaviour = async () => {
            throw new AppError(422, 'mailbox_login_failed', `The ${protocol.toUpperCase()} login was refused`, { protocol, reason: 'EAUTH' });
          };
          const res = await register(alice.headers, { provider: 'gmail', address: 'a@gmail.com', appPassword: 'wrong-password' });
          expect(res.statusCode).toBe(422);
          expect(res.json()).toMatchObject({ error: 'mailbox_login_failed', protocol, requestId: expect.any(String) });
          expect(res.body).not.toContain('wrong-password');
        }
        expect(await c.mailboxes.countDocuments({})).toBe(0);
      });

      it('provider unreachable → 502 mail_server_unreachable; nothing is stored', async () => {
        const alice = await user('alice');
        verifyBehaviour = async () => {
          throw new AppError(502, 'mail_server_unreachable', 'Could not reach the IMAP server', { protocol: 'imap', reason: 'ETIMEDOUT' });
        };
        const res = await register(alice.headers, { provider: 'aruba', address: 'a@x.it', appPassword: 'pw' });
        expect(res.statusCode).toBe(502);
        expect(res.json().error).toBe('mail_server_unreachable');
        expect(await c.mailboxes.countDocuments({})).toBe(0);
      });

      it('an unexpected error from the verifier is a plain 500, with no detail', async () => {
        const alice = await user('alice');
        verifyBehaviour = async () => {
          throw new Error('IMAP said: LOGIN alice@gmail.com hunter2 failed');
        };
        const res = await register(alice.headers, { provider: 'gmail', address: 'a@gmail.com', appPassword: 'hunter2' });
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('hunter2');
        expect(res.body).not.toContain('IMAP said');
        expect(await c.mailboxes.countDocuments({})).toBe(0);
      });
    });

    describe('duplicates', () => {
      it('the same address twice → 409 mailbox_exists, and no second login is attempted', async () => {
        const alice = await user('alice');
        const body = { provider: 'gmail', address: 'a@gmail.com', appPassword: 'x' };
        expect((await register(alice.headers, body)).statusCode).toBe(201);
        const again = await register(alice.headers, { ...body, address: 'A@GMAIL.COM' });
        expect(again.statusCode).toBe(409);
        expect(again.json().error).toBe('mailbox_exists');
        expect(calls).toHaveLength(1);
        expect(await c.mailboxes.countDocuments({})).toBe(1);
      });

      it('the same address under the other provider is still the same mailbox → 409', async () => {
        const alice = await user('alice');
        await register(alice.headers, { provider: 'gmail', address: 'a@x.it', appPassword: 'x' });
        const res = await register(alice.headers, { provider: 'aruba', address: 'a@x.it', appPassword: 'x' });
        expect(res.statusCode).toBe(409);
      });

      it('another user may register the same address', async () => {
        const alice = await user('alice');
        const bob = await user('bob');
        expect((await register(alice.headers, { provider: 'gmail', address: 'shared@gmail.com', appPassword: 'x' })).statusCode).toBe(201);
        expect((await register(bob.headers, { provider: 'gmail', address: 'shared@gmail.com', appPassword: 'x' })).statusCode).toBe(201);
      });

      it('two registrations of one address racing: exactly one is stored, the other is a 409', async () => {
        const alice = await user('alice');
        verifyBehaviour = () => new Promise((resolve) => setTimeout(resolve, 50)); // both pass the first check
        const results = await Promise.all(
          [1, 2, 3].map(() => register(alice.headers, { provider: 'gmail', address: 'race@gmail.com', appPassword: 'x' })),
        );
        expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
        expect(await c.mailboxes.countDocuments({})).toBe(1);
      });
    });

    describe('scopes and rate limit', () => {
      it('needs mailboxes:write: mail:read alone and the LLM preset get 403, before any login attempt', async () => {
        const reader = await user('reader', ['mail:read']);
        const llm = await user('llm', LLM_PRESET);
        for (const who of [reader, llm]) {
          const res = await register(who.headers, { provider: 'gmail', address: 'a@gmail.com', appPassword: 'x' });
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: 'insufficient_scope', scope: 'mailboxes:write' });
        }
        expect(calls).toHaveLength(0);
      });

      it('is rate-limited per user, so one user cannot use the server to guess passwords', async () => {
        const limited = await buildTestApp({ rateLimit: { authMax: 2, adminMax: 1000, mailMax: 1000, window: '1 minute' } }, { mailVerifier: verifier });
        await limited.ready();
        try {
          const mk = async (name: string) => {
            const userId = await seedUser(limited, name);
            return bearer((await seedApiToken(limited, userId, ['mailboxes:write'])).token);
          };
          const alice = await mk('alice');
          const bob = await mk('bob');
          const attempt = (headers: Record<string, string>, n: number) =>
            limited.inject({ method: 'POST', url: '/mailboxes', headers, payload: { provider: 'gmail', address: `a${n}@gmail.com`, appPassword: 'x' } });

          expect((await attempt(alice, 1)).statusCode).toBe(201);
          expect((await attempt(alice, 2)).statusCode).toBe(201);
          const blocked = await attempt(alice, 3);
          expect(blocked.statusCode).toBe(429);
          expect(blocked.json().error).toBe('rate_limited');
          expect((await attempt(bob, 4)).statusCode).toBe(201); // another user has their own budget
          // A request with no valid token is stopped by the guard first and uses up nothing.
          expect((await limited.inject({ method: 'POST', url: '/mailboxes' })).statusCode).toBe(401);
        } finally {
          await closeTestApp(limited);
        }
      });
    });
  });

  describe('GET /mailboxes', () => {
    it('lists only the caller’s mailboxes, oldest first, without credentials', async () => {
      const alice = await user('alice');
      const bob = await user('bob');
      await register(alice.headers, { provider: 'gmail', address: 'first@gmail.com', appPassword: 'secret-one' });
      await register(alice.headers, { provider: 'aruba', address: 'second@x.it', appPassword: 'secret-two', label: 'Work' });
      await register(bob.headers, { provider: 'gmail', address: 'bobs@gmail.com', appPassword: 'secret-bob' });

      const res = await app.inject({ method: 'GET', url: '/mailboxes', headers: alice.headers });
      expect(res.statusCode).toBe(200);
      const { items } = res.json();
      expect(items).toHaveLength(2);
      expect(items[0]).toEqual({
        id: expect.any(String),
        provider: 'gmail',
        address: 'first@gmail.com',
        label: null,
        createdAt: expect.any(String),
        watching: false,
      });
      expect(items[1]).toMatchObject({ provider: 'aruba', address: 'second@x.it', label: 'Work' });
      for (const secret of ['secret-one', 'secret-two', 'secret-bob', 'credEnc', 'bobs@gmail.com']) {
        expect(res.body).not.toContain(secret);
      }
    });

    it('is empty for a user with no mailboxes, and needs mail:read', async () => {
      const alice = await user('alice');
      expect((await app.inject({ method: 'GET', url: '/mailboxes', headers: alice.headers })).json()).toEqual({ items: [] });
      const writer = await user('writer', ['mailboxes:write']);
      expect((await app.inject({ method: 'GET', url: '/mailboxes', headers: writer.headers })).statusCode).toBe(403);
    });
  });

  describe('DELETE /mailboxes/:id', () => {
    async function mailboxOf(who: { headers: Record<string, string> }, address = 'a@gmail.com') {
      return (await register(who.headers, { provider: 'gmail', address, appPassword: 'x' })).json().id as string;
    }

    it('204: the mailbox and its stored credentials are gone', async () => {
      const alice = await user('alice');
      const id = await mailboxOf(alice);
      const res = await app.inject({ method: 'DELETE', url: `/mailboxes/${id}`, headers: alice.headers });
      expect(res.statusCode).toBe(204);
      expect(await c.mailboxes.countDocuments({ _id: new ObjectId(id) })).toBe(0);
      expect((await app.inject({ method: 'GET', url: '/mailboxes', headers: alice.headers })).json()).toEqual({ items: [] });
    });

    it('another user’s mailbox → 404 (never 403), and it is left alone', async () => {
      const alice = await user('alice');
      const bob = await user('bob');
      const id = await mailboxOf(alice);
      const res = await app.inject({ method: 'DELETE', url: `/mailboxes/${id}`, headers: bob.headers });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('not_found');
      expect(await c.mailboxes.countDocuments({ _id: new ObjectId(id) })).toBe(1);
    });

    it('unknown id → 404; malformed id → 400; deleting twice → 404', async () => {
      const alice = await user('alice');
      expect((await app.inject({ method: 'DELETE', url: `/mailboxes/${new ObjectId().toHexString()}`, headers: alice.headers })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: '/mailboxes/mbx1', headers: alice.headers })).statusCode).toBe(400);
      const id = await mailboxOf(alice);
      await app.inject({ method: 'DELETE', url: `/mailboxes/${id}`, headers: alice.headers });
      expect((await app.inject({ method: 'DELETE', url: `/mailboxes/${id}`, headers: alice.headers })).statusCode).toBe(404);
    });

    it('needs mailboxes:write', async () => {
      const alice = await user('alice');
      const id = await mailboxOf(alice);
      const reader = { headers: bearer((await seedApiToken(app, alice.userId, ['mail:read'])).token) };
      const res = await app.inject({ method: 'DELETE', url: `/mailboxes/${id}`, headers: reader.headers });
      expect(res.statusCode).toBe(403);
      expect(await c.mailboxes.countDocuments({ _id: new ObjectId(id) })).toBe(1);
    });
  });

  describe('credentials() (used by reading mail, drafts and the watcher)', () => {
    it('returns the plain password for the owner only', async () => {
      const alice = await user('alice');
      const bob = await user('bob');
      const id = new ObjectId(
        (await register(alice.headers, { provider: 'aruba', address: 'a@x.it', appPassword: ARUBA_PASSWORD })).json().id as string,
      );
      expect(await app.mailboxService.credentials(alice.userId, id)).toEqual({
        provider: 'aruba',
        address: 'a@x.it',
        password: ARUBA_PASSWORD,
      });
      expect(await app.mailboxService.credentials(bob.userId, id)).toBeNull();
      expect(await app.mailboxService.credentials(alice.userId, new ObjectId())).toBeNull();
    });

    it('refuses a ciphertext copied into another mailbox or another user’s record', async () => {
      const alice = await user('alice');
      const bob = await user('bob');
      const aId = new ObjectId((await register(alice.headers, { provider: 'gmail', address: 'a@gmail.com', appPassword: 'alice-secret' })).json().id as string);
      const bId = new ObjectId((await register(bob.headers, { provider: 'gmail', address: 'b@gmail.com', appPassword: 'bob-secret' })).json().id as string);
      const stolen = (await c.mailboxes.findOne({ _id: aId }))!.credEnc;
      await c.mailboxes.updateOne({ _id: bId }, { $set: { credEnc: stolen } });
      await expect(app.mailboxService.credentials(bob.userId, bId)).rejects.toThrow();
    });
  });
});
