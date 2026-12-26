import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import type { SendTo } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { AppError } from '../src/lib/errors.js';
import type { MailReader } from '../src/services/mail-reader.js';
import type { MailWriter } from '../src/services/mail-writer.js';
import { bearer, buildTestApp, closeTestApp, loginUser, seedApiToken } from './helpers.js';

/** Sending with an API token — SPEC §5.5. SMTP is a fake: no socket is opened. */

const DAILY = 3;

describe('sending with a token', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  const sent: string[][] = [];
  let failSend: AppError | null = null;
  /** Runs while the message is going out. */
  let during: (() => Promise<unknown>) | null = null;
  /** Runs while the copy in Sent is saved (Aruba, iCloud). */
  let saving: (() => Promise<unknown>) | null = null;
  let n = 0;

  const writer: MailWriter = {
    async saveDraft() {
      return { folder: 'Drafts', uid: 1, uidValidity: '1' };
    },
    async removeDraft() {
      return true;
    },
    async send(_access, { envelopeTo }) {
      await during?.();
      if (failSend) throw failSend;
      sent.push(envelopeTo);
    },
    async saveSent() {
      await saving?.();
    },
  };

  beforeAll(async () => {
    app = await buildTestApp({ tokenSendsPerDay: DAILY }, { mailWriter: writer, mailReader: {} as MailReader, mailVerifier: async () => {} });
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(() => {
    sent.length = 0;
    failSend = null;
    during = null;
    saving = null;
  });

  async function setup(sendTo: SendTo = 'anyone') {
    const { userId, session } = await loginUser(app, `sender-${++n}`);
    const seeded = await seedApiToken(app, userId, ['drafts:write', 'mailboxes:write'], { sendTo, name: 'agent' });
    const headers = bearer(seeded.token);
    const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, h: Record<string, string> = headers) =>
      app.inject({ method, url, headers: h, ...(payload ? { payload } : {}) });
    const box = (await call('POST', '/mailboxes', { provider: 'gmail', address: `s${n}@gmail.com`, appPassword: 'pw-secret-1' })).json().id as string;
    const draft = async (more: object = {}) =>
      (await call('POST', `/mailboxes/${box}/drafts`, { to: ['bob@x.test'], subject: 'Hi', text: 'Hello', ...more })).json() as { id: string };
    const send = (id: string, rev = 0, h?: Record<string, string>) => call('POST', `/drafts/${id}/send`, { rev }, h);
    const approve = (email: string) => call('POST', '/me/recipients', { email }, session);
    const log = async () => (await call('GET', '/me/send-log', undefined, session)).json().items as Array<Record<string, unknown>>;
    return { userId, session, tokenId: seeded.id, headers, call, box, draft, send, approve, log };
  }

  describe('the permission', () => {
    const create = (session: Record<string, string>, payload: object) => app.inject({ method: 'POST', url: '/me/api-tokens', headers: session, payload });

    it('§5.5 is none unless chosen, whatever the preset, and is listed', async () => {
      const t = await setup();
      for (const preset of ['llm', 'full']) {
        const res = await create(t.session, { name: preset, preset });
        expect(res.json()).toMatchObject({ sendTo: 'none' });
      }
      const chosen = await create(t.session, { name: 'sends', preset: 'llm', sendTo: 'approved' });
      expect(chosen.statusCode).toBe(201);
      expect(chosen.json()).toMatchObject({ sendTo: 'approved' });
      const { items } = (await t.call('GET', '/me/api-tokens', undefined, t.session)).json();
      expect(items.map((i: { sendTo: string }) => i.sendTo)).toEqual(['anyone', 'none', 'none', 'approved']);
      const seen = await app.inject({ url: `/admin/users/${t.userId.toHexString()}`, headers: bearer(app.config.adminToken) });
      expect(seen.json().apiTokens[0]).toMatchObject({ sendTo: 'anyone' });
    });

    it('§5.5 needs drafts:write, and one of the three values', async () => {
      const t = await setup();
      for (const bad of [
        { scopes: ['mail:read'], sendTo: 'approved' },
        { scopes: ['mail:read'], sendTo: 'anyone' },
        { preset: 'full', sendTo: 'everyone' },
      ]) {
        expect((await create(t.session, { name: 'x', ...bad })).statusCode, JSON.stringify(bad)).toBe(400);
      }
      expect((await create(t.session, { name: 'x', scopes: ['mail:read'] })).statusCode).toBe(201);
    });

    it('§5.5 survives a rotation', async () => {
      const t = await setup('approved');
      await t.approve('bob@x.test');
      const [ok, refused] = [await t.draft(), await t.draft({ to: ['eve@x.test'] })];
      const { token } = (await t.call('POST', `/me/api-tokens/${t.tokenId.toHexString()}/rotate`, undefined, t.session)).json();
      expect((await t.send(ok.id)).statusCode).toBe(401);
      expect((await t.send(ok.id, 0, bearer(token))).statusCode).toBe(200);
      expect((await t.send(refused.id, 0, bearer(token))).json().error).toBe('recipient_not_approved');
    });

    it.each([['none'], [undefined], ['mail:send'], [true]])('§5.5 a stored token with sendTo %s cannot send', async (stored) => {
      const t = await setup('anyone');
      const { id } = await t.draft();
      await c.apiTokens.updateOne({ _id: t.tokenId }, stored === undefined ? { $unset: { sendTo: '' } } : { $set: { sendTo: stored as never } });
      const res = await t.send(id);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('send_not_allowed');
      expect(sent).toEqual([]);
    });
  });

  describe('approved recipients', () => {
    it('§5.5 only a session can list, add and remove them; each user has their own', async () => {
      const t = await setup('approved');
      const other = await setup('approved');
      const first = await t.approve('Bob@X.test');
      expect(first.statusCode).toBe(201);
      expect(first.json()).toEqual({ id: expect.any(String), email: 'bob@x.test', createdAt: expect.any(String) });
      const again = await t.approve('bob@x.test');
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
      expect((await t.approve('Bob <bob@x.test>')).statusCode).toBe(400);

      expect((await t.call('POST', '/me/recipients', { email: 'eve@x.test' })).statusCode).toBe(401);
      expect((await other.call('GET', '/me/recipients', undefined, other.session)).json()).toEqual({ items: [] });
      const url = `/me/recipients/${first.json().id}`;
      expect((await other.call('DELETE', url, undefined, other.session)).statusCode).toBe(404);
      expect((await t.call('DELETE', url)).statusCode).toBe(401);
      expect((await t.call('DELETE', url, undefined, t.session)).statusCode).toBe(204);
      expect((await t.call('GET', '/me/recipients', undefined, t.session)).json()).toEqual({ items: [] });
    });

    it.each(['to', 'cc', 'bcc'])('§5.5 one address in %s that is not approved stops the message', async (field) => {
      const t = await setup('approved');
      await t.approve('bob@x.test');
      const { id } = await t.draft({ to: ['bob@x.test'], [field]: ['bob@x.test', 'Eve@x.test'] });
      const res = await t.send(id);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'recipient_not_approved', recipients: ['Eve@x.test'] });
      expect(res.json().message).not.toContain('Eve');
      expect(sent).toEqual([]);
      expect(await t.log()).toEqual([]);
      expect((await t.call('GET', `/drafts/${id}`)).json()).toMatchObject({ status: 'draft', sendUncertain: false });

      await t.approve('eve@x.test');
      expect((await t.send(id)).statusCode).toBe(200);
      expect(sent).toHaveLength(1);
    });

    it('§5.5 a contact gives no permission, and approval shows on the contact', async () => {
      const t = await setup('approved');
      const contacts = bearer((await seedApiToken(app, t.userId, ['contacts:read', 'contacts:write'])).token);
      const saved = await app.inject({ method: 'PUT', url: '/contacts', headers: contacts, payload: { name: 'Eve', email: 'eve@x.test' } });
      expect(saved.json()).toMatchObject({ approved: false });
      expect((await t.send((await t.draft({ to: ['eve@x.test'] })).id)).json().error).toBe('recipient_not_approved');

      await t.approve('eve@x.test');
      const list = () => app.inject({ url: '/contacts', headers: contacts });
      expect((await list()).json().items).toMatchObject([{ email: 'eve@x.test', approved: true }]);
      // A new address for the same name is a new address: not approved.
      const moved = await app.inject({ method: 'PUT', url: '/contacts', headers: contacts, payload: { name: 'Eve', email: 'evil@x.test' } });
      expect(moved.json()).toMatchObject({ approved: false, previousEmail: 'eve@x.test' });
    });

    it('§5.5 taking an approval back works at once', async () => {
      const t = await setup('approved');
      const { id: recipient } = (await t.approve('bob@x.test')).json();
      const { id } = await t.draft();
      await t.call('DELETE', `/me/recipients/${recipient}`, undefined, t.session);
      expect((await t.send(id)).statusCode).toBe(403);
    });
  });

  describe('sending', () => {
    it('§5.5 sends to anyone when allowed, and records it where the token cannot reach', async () => {
      const t = await setup();
      const { id } = await t.draft({ cc: ['cy@x.test'], bcc: ['dee@x.test'] });
      const res = await t.send(id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id, status: 'sent', messageId: expect.stringMatching(/^<.+>$/) });
      expect(sent).toEqual([['bob@x.test', 'cy@x.test', 'dee@x.test']]);

      expect((await t.call('DELETE', `/drafts/${id}`)).statusCode).toBe(204);
      expect((await t.call('GET', '/me/send-log')).statusCode).toBe(401);
      expect(await t.log()).toEqual([
        {
          id: expect.any(String), tokenName: 'agent', draftId: id, from: `s${n}@gmail.com`, to: ['bob@x.test'], cc: ['cy@x.test'], bcc: ['dee@x.test'],
          subject: 'Hi', attachments: [], at: expect.any(String), outcome: 'sent',
        },
      ]);
      expect(await (await setup()).log()).toEqual([]);
    });

    it('§5.5 what the user sends is not in the log and does not count', async () => {
      const t = await setup();
      for (let i = 0; i <= DAILY; i++) {
        const { id } = await t.draft();
        expect((await t.call('POST', `/me/drafts/${id}/send`, { rev: 0 }, t.session)).statusCode).toBe(200);
      }
      expect(await t.log()).toEqual([]);
      expect((await t.send((await t.draft()).id)).statusCode).toBe(200);
    });

    it('§5.5 sends only the revision that was read, only once, and only the user’s own drafts', async () => {
      const t = await setup();
      const { id } = await t.draft();
      expect((await t.call('POST', `/drafts/${id}/send`, {})).statusCode).toBe(400);
      await t.call('PATCH', `/drafts/${id}`, { to: ['other@x.test'] });
      expect((await t.send(id, 0)).json().error).toBe('draft_changed');
      expect((await (await setup()).send(id, 1)).statusCode).toBe(404);
      const twice = await Promise.all([t.send(id, 1), t.send(id, 1)]);
      expect(twice.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect((await t.send(id, 1)).json().error).toBe('draft_not_sendable');
      expect(sent).toEqual([['other@x.test']]);
    });

    it('§5.5 a refusal by the provider is recorded and can be tried again', async () => {
      const t = await setup();
      const { id } = await t.draft();
      failSend = new AppError(422, 'send_rejected', 'no', { protocol: 'smtp' });
      expect((await t.send(id)).statusCode).toBe(422);
      expect(await t.log()).toMatchObject([{ outcome: 'failed' }]);
      failSend = null;
      expect((await t.send(id)).statusCode).toBe(200);
      expect((await t.log()).map((e) => e.outcome)).toEqual(['sent', 'failed']);
    });

    it('§5.5 after a send without an answer no token can send that draft, even edited; the user can', async () => {
      const t = await setup();
      const { id } = await t.draft();
      failSend = new AppError(502, 'send_unconfirmed', 'maybe', { protocol: 'smtp' });
      const res = await t.send(id);
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe('send_unconfirmed');
      expect(await t.log()).toMatchObject([{ outcome: 'unknown' }]);
      expect((await t.call('GET', `/drafts/${id}`)).json()).toMatchObject({ status: 'draft', sendUncertain: true });

      failSend = null;
      const again = await t.send(id);
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBe('send_unconfirmed');
      await t.call('PATCH', `/drafts/${id}`, { text: 'once more' });
      expect((await t.send(id, 1)).statusCode).toBe(409);
      expect(sent).toEqual([]);

      expect((await t.call('POST', `/me/drafts/${id}/send`, { rev: 1 }, t.session)).statusCode).toBe(200);
      expect((await t.call('GET', `/drafts/${id}`)).json()).toMatchObject({ status: 'sent', sendUncertain: false });
    });

    it('§5.5 the user’s own unconfirmed send stops tokens too', async () => {
      const t = await setup();
      const { id } = await t.draft();
      failSend = new AppError(502, 'send_unconfirmed', 'maybe', { protocol: 'smtp' });
      expect((await t.call('POST', `/me/drafts/${id}/send`, { rev: 0 }, t.session)).statusCode).toBe(502);
      failSend = null;
      expect((await t.send(id)).statusCode).toBe(409);
    });

    it('§5.5 a send the server died in stays closed to tokens, and is shown as uncertain', async () => {
      const t = await setup();
      const { id } = await t.draft();
      await c.drafts.updateOne({ _id: new ObjectId(id) }, { $set: { status: 'sending', sendingAt: new Date(Date.now() - 6 * 60_000) } });
      expect((await t.send(id)).statusCode).toBe(409);
      expect((await t.call('GET', `/drafts/${id}`)).json()).toMatchObject({ status: 'draft', sendUncertain: true });
      // The user's retry is refused: that says nothing about the first attempt, so tokens stay out.
      failSend = new AppError(422, 'send_rejected', 'no', { protocol: 'smtp' });
      expect((await t.call('POST', `/me/drafts/${id}/send`, { rev: 0 }, t.session)).statusCode).toBe(422);
      failSend = null;
      expect((await t.send(id)).statusCode).toBe(409);
      expect((await t.call('POST', `/me/drafts/${id}/send`, { rev: 0 }, t.session)).statusCode).toBe(200);
    });

    it('§5.5 the record is there, as unknown, before the message leaves', async () => {
      const t = await setup();
      let seen: unknown;
      during = async () => {
        seen = await t.log();
      };
      expect((await t.send((await t.draft()).id)).statusCode).toBe(200);
      expect(seen).toMatchObject([{ outcome: 'unknown' }]);
    });
  });

  it('§5.5 the record says sent before the clean-up, and a clean-up that fails changes nothing', async () => {
    const t = await setup();
    const box = (await t.call('POST', '/mailboxes', { provider: 'aruba', address: `s${n}@example.test`, appPassword: 'pw-secret-1' })).json().id;
    const { id } = (await t.call('POST', `/mailboxes/${box}/drafts`, { to: ['bob@x.test'], subject: 'Hi', text: 'Hello' })).json();
    let seen: unknown;
    saving = async () => {
      seen = await t.log();
      throw new Error('IMAP is down');
    };
    expect((await t.send(id)).statusCode).toBe(200);
    expect(seen).toMatchObject([{ outcome: 'sent' }]);
    expect(await t.log()).toMatchObject([{ outcome: 'sent' }]);
  });

  describe('limits', () => {
    it('§5.5 the daily limit holds for all of a user’s tokens, also at the same moment', async () => {
      const t = await setup();
      const second = bearer((await seedApiToken(app, t.userId, ['drafts:write'], { sendTo: 'anyone' })).token);
      const ids = await Promise.all(Array.from({ length: DAILY + 3 }, async () => (await t.draft()).id));
      const all = await Promise.all(ids.map((id, i) => t.send(id, 0, i % 2 ? second : undefined)));
      expect(all.filter((r) => r.statusCode === 200)).toHaveLength(DAILY);
      const refused = all.filter((r) => r.statusCode === 429);
      expect(refused).toHaveLength(3);
      expect(refused[0]!.json().error).toBe('send_limit');
      expect(sent).toHaveLength(DAILY);

      // The draft is given back, and the user is not held by the limit; nor is anyone else.
      const left = ids[all.findIndex((r) => r.statusCode === 429)]!;
      expect((await t.call('POST', `/me/drafts/${left}/send`, { rev: 0 }, t.session)).statusCode).toBe(200);
      const other = await setup();
      expect((await other.send((await other.draft()).id)).statusCode).toBe(200);

      // The next day starts again.
      await c.sendCounts.updateMany({ userId: t.userId }, { $set: { day: '2020-01-01' } });
      expect((await t.send((await t.draft()).id)).statusCode).toBe(200);
    });

    it('§5.5 0 a day turns sending with tokens off; the rate limit is not shared with the user', async () => {
      const off = await buildTestApp(
        { tokenSendsPerDay: 0, rateLimit: { authMax: 4, adminMax: 1000, mailMax: 1000, window: '1 minute' } },
        { mailWriter: writer, mailReader: {} as MailReader, mailVerifier: async () => {} },
      );
      try {
        await off.ready();
        const { userId, session } = await loginUser(off, 'nobody-sends');
        const headers = bearer((await seedApiToken(off, userId, ['drafts:write', 'mailboxes:write'], { sendTo: 'anyone' })).token);
        const post = (url: string, payload: object, h = headers) => off.inject({ method: 'POST', url, headers: h, payload });
        const box = (await post('/mailboxes', { provider: 'gmail', address: 'a@gmail.com', appPassword: 'pw-secret-1' })).json().id;
        const { id } = (await post(`/mailboxes/${box}/drafts`, { to: ['bob@x.test'], subject: 's', text: 't' })).json();
        for (let i = 0; i < 4; i++) expect((await post(`/drafts/${id}/send`, { rev: 0 })).json().error).toBe('send_limit');
        expect((await post(`/drafts/${id}/send`, { rev: 0 })).json().error).toBe('rate_limited');
        expect(sent).toEqual([]);
        expect((await post(`/me/drafts/${id}/send`, { rev: 0 }, session)).statusCode).toBe(200);
      } finally {
        await closeTestApp(off);
      }
    });
  });
});
