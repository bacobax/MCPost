import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { collections } from '../src/db/collections.js';
import { buildTestApp, closeTestApp, testConfig } from './helpers.js';

const PASSWORD = 'correct horse battery staple';
const admin = { authorization: `Bearer ${testConfig().adminToken}` };

/** Deleting users and invites for good, and the admin's view of a user (SPEC §1.2, §1.5). */
describe('admin delete and user detail', () => {
  let app: FastifyInstance;
  /** Run while the fake provider login is in progress. */
  let during: (() => Promise<unknown>) | null = null;

  beforeAll(async () => {
    app = await buildTestApp({}, { mailVerifier: async () => void (await during?.()) });
  });
  afterAll(async () => closeTestApp(app));

  async function account(username: string) {
    const invite = (await app.inject({ method: 'POST', url: '/admin/invites', headers: admin })).json();
    const user = (
      await app.inject({ method: 'POST', url: '/auth/register', payload: { inviteCode: invite.code, username, password: PASSWORD } })
    ).json();
    const session = (await app.inject({ method: 'POST', url: '/auth/login', payload: { username, password: PASSWORD } })).json();
    const token = (
      await app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        headers: { authorization: `Bearer ${session.accessToken}` },
        payload: { name: 'script', preset: 'full' },
      })
    ).json().token as string;
    return { id: user.id as string, inviteId: invite.id as string, session, auth: { authorization: `Bearer ${token}` }, token };
  }

  const addMailbox = (auth: { authorization: string }, address: string) =>
    app.inject({ method: 'POST', url: '/mailboxes', headers: auth, payload: { provider: 'gmail', address, appPassword: 'app-secret-value' } });

  async function documentsOf(id: string): Promise<number> {
    const c = collections(app.mongo.db);
    const userId = new ObjectId(id);
    const counts = await Promise.all(
      [c.sessions, c.apiTokens, c.mailboxes, c.drafts, c.contacts, c.recipients, c.sendCounts, c.sendLog, c.threads, c.threadMessages, c.watchState].map((x) =>
        x.countDocuments({ userId } as never),
      ),
    );
    return counts.reduce((a, b) => a + b, await c.users.countDocuments({ _id: userId }));
  }

  it('shows mailboxes and tokens, and no secret', async () => {
    const ann = await account('ann');
    expect((await addMailbox(ann.auth, 'ann@example.com')).statusCode).toBe(201);
    const res = await app.inject({ url: `/admin/users/${ann.id}`, headers: admin });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      username: 'ann',
      mailboxes: [{ address: 'ann@example.com', watching: false }],
      apiTokens: [{ name: 'script' }],
      counts: { drafts: 0, threads: 0 },
    });
    for (const secret of ['credEnc', 'tokenHash', 'passwordHash', 'app-secret-value', ann.token, 'v1.']) {
      expect(res.body).not.toContain(secret);
    }
  });

  it('deletes a user with everything, and only that user', async () => {
    const ben = await account('ben');
    const cat = await account('cat');
    await addMailbox(ben.auth, 'ben@example.com');
    await addMailbox(cat.auth, 'cat@example.com');
    for (const { auth } of [ben, cat]) {
      const res = await app.inject({ method: 'PUT', url: '/contacts', headers: auth, payload: { name: 'Dan', email: 'dan@example.com' } });
      expect(res.statusCode).toBe(201);
    }
    for (const { id, session } of [ben, cat]) {
      const userId = new ObjectId(id);
      const headers = { authorization: `Bearer ${session.accessToken}` };
      expect((await app.inject({ method: 'POST', url: '/me/recipients', headers, payload: { email: 'dan@example.com' } })).statusCode).toBe(201);
      const c = collections(app.mongo.db);
      await c.sendCounts.insertOne({ _id: new ObjectId(), userId, day: '2026-01-01', count: 1, expiresAt: new Date(Date.now() + 86_400_000) });
      await c.sendLog.insertOne({
        _id: new ObjectId(), userId, tokenId: new ObjectId(), draftId: new ObjectId(), from: 'a@example.com', to: [], cc: [], bcc: [],
        subject: '', attachments: [], at: new Date(), outcome: 'sent',
      });
    }
    const before = await documentsOf(cat.id);

    const url = `/admin/users/${ben.id}`;
    expect((await app.inject({ method: 'DELETE', url, headers: admin })).statusCode).toBe(204);

    expect(await documentsOf(ben.id)).toBe(0);
    expect(await documentsOf(cat.id)).toBe(before);
    expect((await app.inject({ url: '/mailboxes', headers: ben.auth })).statusCode).toBe(401);
    expect((await app.inject({ url: '/me', headers: { authorization: `Bearer ${ben.session.accessToken}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: ben.session.refreshToken } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url, headers: admin })).statusCode).toBe(404);
    expect((await app.inject({ url, headers: admin })).statusCode).toBe(404);
  });

  it('keeps no mailbox when the user is deleted during the login test', async () => {
    const dan = await account('dan');
    during = () => app.inject({ method: 'DELETE', url: `/admin/users/${dan.id}`, headers: admin });
    const res = await addMailbox(dan.auth, 'dan@example.com');
    during = null;
    expect(res.statusCode).toBe(401);
    expect(await documentsOf(dan.id)).toBe(0);
  });

  it('deletes a used invite for good; without permanent it is still a conflict', async () => {
    const eve = await account('eve');
    const url = `/admin/invites/${eve.inviteId}`;
    expect((await app.inject({ method: 'DELETE', url, headers: admin })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: `${url}?permanent=true`, headers: admin })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `${url}?permanent=true`, headers: admin })).statusCode).toBe(404);
    const list = (await app.inject({ url: '/admin/invites', headers: admin })).json();
    expect(list.items.map((i: { id: string }) => i.id)).not.toContain(eve.inviteId);
  });
});
