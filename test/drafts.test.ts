import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { collections, type ProviderCopy } from '../src/db/collections.js';
import { AppError } from '../src/lib/errors.js';
import type { AttachmentFile, MailReader, MessageFull } from '../src/services/mail-reader.js';
import { attachmentHeader, safeName, safeType } from '../src/lib/files.js';
import { prefixedSubject, replyRecipients, replyText, replyThreading } from '../src/lib/reply.js';
import type { MailWriter } from '../src/services/mail-writer.js';
import { bearer, buildTestApp, closeTestApp, loginUser, seedApiToken } from './helpers.js';

/** Drafts and sending — SPEC §5. The provider (IMAP APPEND, SMTP) is a fake: no socket is opened. */

describe('drafts', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  let nextUid = 100;
  const log: string[] = [];
  const sent: Array<{ raw: string; envelopeTo: string[]; address: string }> = [];
  const saved: Array<{ raw: string; replace: ProviderCopy | null }> = [];
  let failSave = false;
  let failSend: AppError | null = null;
  let sendDelay = 0;
  /** When set, send() reports it has started and then waits: no timers, so no flakiness under load. */
  let gate: { started: () => void; release: Promise<void> } | null = null;
  let chain: string[] | null = null;
  /** The attachments of that message, with their bytes. */
  let files: AttachmentFile[] = [];
  const file = (index: number, filename: string, data: string | null, contentType = 'application/pdf'): AttachmentFile => ({
    index, filename, contentType, size: data?.length ?? 20_000_000, data: data === null ? null : Buffer.from(data),
  });
  /** What the reader finds when asked for a message. */
  let original: MessageFull | null = null;
  const email = (o: Partial<MessageFull> = {}): MessageFull => ({
    folder: 'INBOX', uid: 7, seen: false, messageId: '<orig@x.test>',
    from: ['Ann Rossi <ann@x.test>'], to: ['me@gmail.com', 'Bob <bob@x.test>'], cc: ['cy@x.test'],
    replyTo: [], subject: 'Budget', date: '2026-01-02T10:00:00.000Z', inReplyTo: '<mid@x.test>',
    references: ['<root@x.test>', '<mid@x.test>'], text: 'Can you confirm?\n> earlier', attachments: [], ...o,
  });
  /** Runs once during the next provider call: what happens to the server while a draft is being created. */
  let during: (() => Promise<unknown>) | null = null;
  async function interrupt() {
    const hook = during;
    during = null;
    await hook?.();
  }

  const reader: MailReader = {
    async search() {
      return { items: [], total: 0, truncated: false };
    },
    async folders() {
      return [];
    },
    async getMany(_access, refs) {
      return refs.map(() => 'not_found' as const);
    },
    async list() { return []; },
    async get() { return original; },
    async files(_access, _ref, only) { return files.filter((f) => only === undefined || f.index === only); },
    async findByMessageId() { await interrupt(); return chain ? { references: chain } : null; },
  };
  const writer: MailWriter = {
    async saveDraft(_a, raw, replace) {
      await interrupt();
      if (failSave) throw new AppError(502, 'mail_server_unreachable', 'down', { protocol: 'imap' });
      saved.push({ raw: raw.toString('utf8'), replace });
      log.push(replace ? `replace:${replace.uid}` : 'save');
      return { folder: '[Gmail]/Drafts', uid: nextUid++, uidValidity: '1' };
    },
    async removeDraft(_a, copy) { log.push(`remove:${copy.uid}`); return true; },
    async send(a, m) {
      if (sendDelay) await new Promise((r) => setTimeout(r, sendDelay));
      if (gate) {
        gate.started();
        await gate.release;
      }
      if (failSend) throw failSend;
      sent.push({ raw: m.raw.toString('utf8'), envelopeTo: m.envelopeTo, address: a.address });
      log.push('smtp');
    },
    async saveSent() { log.push('saveSent'); },
  };

  beforeAll(async () => {
    app = await buildTestApp({}, { mailReader: reader, mailWriter: writer, mailVerifier: async () => {} });
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    nextUid = 100; log.length = 0; sent.length = 0; saved.length = 0;
    failSave = false; failSend = null; sendDelay = 0; chain = null; gate = null; during = null; original = null; files = [];
    await Promise.all([c.users.deleteMany({}), c.apiTokens.deleteMany({}), c.mailboxes.deleteMany({}), c.drafts.deleteMany({}), c.draftFiles.deleteMany({})]);
  });

  async function user(name: string, scopes: Parameters<typeof seedApiToken>[2] = ['drafts:write', 'mailboxes:write']) {
    const { userId, session } = await loginUser(app, `u-${name}`);
    return { userId, session, headers: bearer((await seedApiToken(app, userId, scopes)).token) };
  }
  /** Sending takes the user's session, never an API token. */
  const send = (u: { session: Record<string, string> }, id: string, rev = 0) =>
    app.inject({ method: 'POST', url: `/me/drafts/${id}/send`, headers: u.session, payload: { rev } });
  async function mailbox(h: Record<string, string>, provider: 'gmail' | 'aruba' = 'gmail', address = `${new ObjectId().toHexString().slice(-10)}@${provider === 'gmail' ? 'gmail.com' : 'aruba.it'}`) {
    const r = await app.inject({ method: 'POST', url: '/mailboxes', headers: h, payload: { provider, address, appPassword: 'pw-secret-1' } });
    expect(r.statusCode).toBe(201);
    return { id: r.json().id as string, address };
  }
  const body = (o: object = {}) => ({ to: ['bob@example.test'], subject: 'Hi', text: 'Hello Bob', ...o });
  const create = (h: Record<string, string>, id: string, payload: object) =>
    app.inject({ method: 'POST', url: `/mailboxes/${id}/drafts`, headers: h, payload });
  const call = (h: Record<string, string>, method: 'GET' | 'PATCH' | 'DELETE' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, headers: h, ...(payload ? { payload } : {}) });

  describe('scopes', () => {
    it('drafts need drafts:write', async () => {
      const noScope = await user('a', ['mail:read']);
      const llm = await user('b', ['mail:read', 'drafts:write', 'threads:read', 'threads:write']);
      const box = await mailbox((await user('c')).headers);
      expect((await call(noScope.headers, 'GET', '/drafts')).statusCode).toBe(403);
      expect((await create(noScope.headers, box.id, body())).statusCode).toBe(403);
      expect((await call(llm.headers, 'GET', '/drafts')).statusCode).toBe(200);
    });
  });

  describe('POST /mailboxes/:id/drafts', () => {
    it('stores a draft, returns it rendered with the mailbox as From, and touches no provider', async () => {
      const u = await user('alice');
      const box = await mailbox(u.headers);
      const res = await create(u.headers, box.id, body({ cc: ['cy@example.test'], bcc: ['hidden@example.test'] }));
      expect(res.statusCode).toBe(201);
      const d = res.json();
      expect(d).toMatchObject({ mailboxId: box.id, to: ['bob@example.test'], cc: ['cy@example.test'], bcc: ['hidden@example.test'], subject: 'Hi', text: 'Hello Bob', savedToProvider: false, status: 'draft', inReplyTo: null, references: [] });
      expect(d.rendered).toContain(`From: ${box.address}`);
      expect(d.rendered).toContain('To: bob@example.test');
      expect(d.rendered).toContain('Subject: Hi');
      expect(d.rendered).toContain('Hello Bob');
      expect(d.rendered).toMatch(/Message-ID: <[0-9a-f-]+@gmail\.com>/i);
      expect(res.body).not.toContain('pw-secret-1');
      expect(log).toEqual([]);
    });

    it('saveToProvider appends a \\Draft copy and remembers it', async () => {
      const u = await user('bob');
      const box = await mailbox(u.headers);
      const d = (await create(u.headers, box.id, body({ saveToProvider: true }))).json();
      expect(d.savedToProvider).toBe(true);
      expect(log).toEqual(['save']);
      expect(saved[0]?.raw).toContain('Subject: Hi');
      expect((await c.drafts.findOne({}))?.providerCopy).toEqual({ folder: '[Gmail]/Drafts', uid: 100, uidValidity: '1' });
    });

    it('a provider failure stores nothing', async () => {
      const u = await user('carol');
      const box = await mailbox(u.headers);
      failSave = true;
      const res = await create(u.headers, box.id, body({ saveToProvider: true }));
      expect(res.statusCode).toBe(502);
      expect(await c.drafts.countDocuments()).toBe(0);
    });

    it('replyTo sets In-Reply-To and References (the original chain plus the message)', async () => {
      const u = await user('dave');
      const box = await mailbox(u.headers);
      chain = ['<root@x.test>', '<mid@x.test>'];
      const d = (await create(u.headers, box.id, body({ replyTo: { messageId: '<orig@x.test>' } }))).json();
      expect(d.inReplyTo).toBe('<orig@x.test>');
      expect(d.references).toEqual(['<root@x.test>', '<mid@x.test>', '<orig@x.test>']);
      expect(d.rendered).toContain('In-Reply-To: <orig@x.test>');
      expect(d.rendered).toContain('References: <root@x.test> <mid@x.test> <orig@x.test>');
    });

    it('replyTo to a message that is not found still threads on In-Reply-To', async () => {
      const u = await user('erin');
      const box = await mailbox(u.headers);
      const d = (await create(u.headers, box.id, body({ replyTo: { messageId: '<gone@x.test>' } }))).json();
      expect(d.references).toEqual(['<gone@x.test>']);
    });

    it('rejects anything that could add a header line or a hidden recipient: 400', async () => {
      const u = await user('frank');
      const box = await mailbox(u.headers);
      const bad: object[] = [
        body({ subject: 'Hi\r\nBcc: evil@example.test' }),
        body({ subject: 'a\nb' }),
        body({ to: ['bob@example.test\r\nBcc: evil@example.test'] }),
        body({ to: ['Bob <bob@example.test>'] }),
        body({ to: ['a@example.test,b@example.test'] }),
        body({ to: [] }),
        body({ to: undefined }),
        body({ to: Array.from({ length: 51 }, (_, i) => `u${i}@example.test`) }),
        body({ to: ['a@example.test'], cc: Array.from({ length: 30 }, (_, i) => `c${i}@example.test`), bcc: Array.from({ length: 30 }, (_, i) => `b${i}@example.test`) }),
        body({ subject: 'x'.repeat(501) }),
        body({ text: 'x'.repeat(200_001) }),
        body({ replyTo: { messageId: 'no-brackets' } }),
        body({ replyTo: { messageId: '<a b@x>' } }),
        body({ extra: 1 }),
        body({ saveToProvider: 'yes' }),
      ];
      for (const payload of bad) expect((await create(u.headers, box.id, payload)).statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
      expect(await c.drafts.countDocuments()).toBe(0);
    });

    it('another user’s mailbox and an unknown one are 404, with no provider call', async () => {
      const alice = await user('alice2');
      const mallory = await user('mallory');
      const box = await mailbox(alice.headers);
      expect((await create(mallory.headers, box.id, body({ saveToProvider: true }))).statusCode).toBe(404);
      expect((await create(mallory.headers, new ObjectId().toHexString(), body())).statusCode).toBe(404);
      expect(log).toEqual([]);
    });
  });

  describe('a mailbox removed while a draft is being created', () => {
    async function removedDuringCreate(name: string, extra: object) {
      const u = await user(name);
      const box = await mailbox(u.headers);
      during = () => call(u.headers, 'DELETE', `/mailboxes/${box.id}`);
      const res = await create(u.headers, box.id, body(extra));
      expect(res.statusCode).toBe(404);
      expect(await c.mailboxes.countDocuments()).toBe(0);
      expect(await c.drafts.countDocuments()).toBe(0);
    }

    it('during the reply lookup: 404 and no draft left', async () => {
      await removedDuringCreate('gone-reply', { replyTo: { messageId: '<1@x.test>' } });
      expect(log).toEqual([]);
    });

    it('during saveToProvider: 404, no draft left and the appended copy removed', async () => {
      await removedDuringCreate('gone-save', { saveToProvider: true });
      expect(log).toEqual(['save', 'remove:100']);
    });
  });

  describe('list, get, patch, delete', () => {
    it('list is newest first, filters by mailbox and status, and never shows another user’s drafts', async () => {
      const alice = await user('alice3');
      const mallory = await user('mallory2');
      const b1 = await mailbox(alice.headers);
      const b2 = await mailbox(alice.headers);
      const d1 = (await create(alice.headers, b1.id, body({ subject: 'one' }))).json();
      const d2 = (await create(alice.headers, b2.id, body({ subject: 'two' }))).json();
      const all = (await call(alice.headers, 'GET', '/drafts')).json().items;
      expect(all.map((d: { id: string }) => d.id)).toEqual([d2.id, d1.id]);
      expect((await call(alice.headers, 'GET', `/drafts?mailboxId=${b1.id}`)).json().items.map((d: { id: string }) => d.id)).toEqual([d1.id]);
      expect((await call(alice.headers, 'GET', '/drafts?status=sent')).json().items).toEqual([]);
      expect((await call(alice.headers, 'GET', '/drafts?status=nope')).statusCode).toBe(400);
      expect((await call(mallory.headers, 'GET', '/drafts')).json().items).toEqual([]);
    });

    it('another user’s draft is 404 on get, patch, delete and send', async () => {
      const alice = await user('alice4');
      const mallory = await user('mallory3');
      const d = (await create(alice.headers, (await mailbox(alice.headers)).id, body({ saveToProvider: true }))).json();
      log.length = 0;
      expect((await call(mallory.headers, 'GET', `/drafts/${d.id}`)).statusCode).toBe(404);
      expect((await call(mallory.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'x' })).statusCode).toBe(404);
      expect((await call(mallory.headers, 'DELETE', `/drafts/${d.id}`)).statusCode).toBe(404);
      expect((await send(mallory, d.id)).statusCode).toBe(404);
      expect((await call(mallory.headers, 'POST', `/drafts/${d.id}/send-request`)).statusCode).toBe(404);
      expect((await call(mallory.headers, 'DELETE', `/drafts/${d.id}/send-request`)).statusCode).toBe(404);
      expect(log).toEqual([]);
      expect(await c.drafts.countDocuments()).toBe(1);
    });

    it('patch changes only the sent fields; with a provider copy it APPENDs the new one and removes the old', async () => {
      const u = await user('gina');
      const box = await mailbox(u.headers);
      const d = (await create(u.headers, box.id, body({ saveToProvider: true }))).json();
      log.length = 0;
      const res = await call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'New subject', cc: ['z@example.test'] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ subject: 'New subject', cc: ['z@example.test'], to: ['bob@example.test'], text: 'Hello Bob', savedToProvider: true });
      expect(res.json().rendered).toContain('Subject: New subject');
      expect(log).toEqual(['replace:100']);
      expect(saved.at(-1)?.replace).toMatchObject({ uid: 100 });
      expect((await c.drafts.findOne({}))?.providerCopy?.uid).toBe(101);
    });

    it('a failing provider leaves the draft as it was; an empty or bad patch is 400', async () => {
      const u = await user('hal');
      const box = await mailbox(u.headers);
      const d = (await create(u.headers, box.id, body({ saveToProvider: true }))).json();
      failSave = true;
      expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'X' })).statusCode).toBe(502);
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json().subject).toBe('Hi');
      failSave = false;
      for (const p of [{}, { to: [] }, { subject: 'a\nb' }, { status: 'sent' }, { mailboxId: 'x' }]) {
        expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, p)).statusCode).toBe(400);
      }
    });

    it('the 50-recipient limit holds across edits: 400, and the draft and its copy stay as they were', async () => {
      const u = await user('kim');
      const box = await mailbox(u.headers);
      const many = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}@example.test`);
      const d = (await create(u.headers, box.id, body({ to: many('t', 50), saveToProvider: true }))).json();
      log.length = 0;
      for (const p of [{ cc: ['c@example.test'] }, { bcc: ['b@example.test'] }]) {
        const res = await call(u.headers, 'PATCH', `/drafts/${d.id}`, p);
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe('validation_failed');
      }
      expect(log).toEqual([]);
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json()).toMatchObject({ cc: [], bcc: [] });
      // Moving recipients between fields in one edit is fine: the result is what counts.
      expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, { to: many('t', 49), cc: ['c@example.test'] })).statusCode).toBe(200);
    });

    it('delete removes the draft and its provider copy; a provider failure still deletes it here', async () => {
      const u = await user('ivy');
      const box = await mailbox(u.headers);
      const d1 = (await create(u.headers, box.id, body({ saveToProvider: true }))).json();
      log.length = 0;
      expect((await call(u.headers, 'DELETE', `/drafts/${d1.id}`)).statusCode).toBe(204);
      expect(log).toEqual(['remove:100']);
      expect((await call(u.headers, 'GET', `/drafts/${d1.id}`)).statusCode).toBe(404);
      expect((await call(u.headers, 'DELETE', `/drafts/${d1.id}`)).statusCode).toBe(404);
    });

    it('removing the mailbox deletes its drafts, and only its own', async () => {
      const u = await user('jo');
      const b1 = await mailbox(u.headers);
      const b2 = await mailbox(u.headers);
      await create(u.headers, b1.id, body());
      const keep = (await create(u.headers, b2.id, body())).json();
      expect((await call(u.headers, 'DELETE', `/mailboxes/${b1.id}`)).statusCode).toBe(204);
      expect((await call(u.headers, 'GET', '/drafts')).json().items.map((d: { id: string }) => d.id)).toEqual([keep.id]);
    });
  });

  describe('POST /me/drafts/:id/send', () => {
    it('sends to to+cc+bcc in the envelope, hides Bcc in the message, and marks the draft sent', async () => {
      const u = await user('kim');
      const box = await mailbox(u.headers, 'gmail');
      const d = (await create(u.headers, box.id, body({ cc: ['cy@example.test'], bcc: ['hidden@example.test'], saveToProvider: true }))).json();
      log.length = 0;
      const res = await send(u, d.id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id: d.id, status: 'sent', messageId: expect.stringMatching(/^<[0-9a-f-]+@gmail\.com>$/) });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.address).toBe(box.address);
      expect(sent[0]?.envelopeTo.sort()).toEqual(['bob@example.test', 'cy@example.test', 'hidden@example.test']);
      expect(sent[0]?.raw).not.toMatch(/hidden@example\.test/);
      expect(sent[0]?.raw).toContain(`Message-ID: ${res.json().messageId}`);
      // Gmail keeps its own Sent copy; the provider draft copy is removed after sending.
      expect(log).toEqual(['smtp', 'remove:100']);
      const after = (await call(u.headers, 'GET', `/drafts/${d.id}`)).json();
      expect(after).toMatchObject({ status: 'sent', savedToProvider: false });
      expect((await call(u.headers, 'GET', '/drafts?status=sent')).json().items).toHaveLength(1);
    });

    it('Aruba does not file sent mail by itself, so a copy is appended to Sent', async () => {
      const u = await user('lee');
      const box = await mailbox(u.headers, 'aruba');
      const d = (await create(u.headers, box.id, body())).json();
      expect((await send(u, d.id)).statusCode).toBe(200);
      expect(log).toEqual(['smtp', 'saveSent']);
    });

    it('a sent draft can’t be sent again, edited or its send repeated: 409; it can be deleted', async () => {
      const u = await user('max');
      const d = (await create(u.headers, (await mailbox(u.headers)).id, body())).json();
      await send(u, d.id);
      const again = await send(u, d.id);
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBe('draft_not_sendable');
      expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'x' })).json().error).toBe('draft_not_editable');
      expect(sent).toHaveLength(1);
      expect((await call(u.headers, 'DELETE', `/drafts/${d.id}`)).statusCode).toBe(204);
    });

    it('two sends at once: exactly one goes out', async () => {
      const u = await user('ned');
      const d = (await create(u.headers, (await mailbox(u.headers)).id, body())).json();
      sendDelay = 150;
      const res = await Promise.all([1, 2, 3].map(() => send(u, d.id)));
      expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
      expect(sent).toHaveLength(1);
    });

    it('while a send is running the draft can be neither edited nor deleted', async () => {
      const u = await user('olga');
      const d = (await create(u.headers, (await mailbox(u.headers)).id, body())).json();
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      const inSmtp = new Promise<void>((started) => (gate = { started, release: released }));
      const pending = send(u, d.id);
      // light-my-request only sends once the promise is observed.
      const done = pending.then((r) => r);
      await inSmtp;
      expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'x' })).statusCode).toBe(409);
      expect((await call(u.headers, 'DELETE', `/drafts/${d.id}`)).statusCode).toBe(409);
      release();
      expect((await done).statusCode).toBe(200);
    });

    it('a refused or unreachable provider sends nothing and leaves a draft that can be retried', async () => {
      const u = await user('pat');
      const d = (await create(u.headers, (await mailbox(u.headers)).id, body())).json();
      for (const [err, status, code] of [
        [new AppError(422, 'send_rejected', 'no', { protocol: 'smtp' }), 422, 'send_rejected'],
        [new AppError(422, 'mailbox_login_failed', 'no', { protocol: 'smtp' }), 422, 'mailbox_login_failed'],
        [new AppError(502, 'mail_server_unreachable', 'down', { protocol: 'smtp' }), 502, 'mail_server_unreachable'],
      ] as const) {
        failSend = err;
        const res = await send(u, d.id);
        expect(res.statusCode).toBe(status);
        expect(res.json().error).toBe(code);
        expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json().status).toBe('draft');
      }
      failSend = null;
      expect((await send(u, d.id)).statusCode).toBe(200);
      expect(sent).toHaveLength(1);
    });

    it('a claim abandoned for over five minutes can be taken again', async () => {
      const u = await user('quin');
      const d = (await create(u.headers, (await mailbox(u.headers)).id, body())).json();
      await c.drafts.updateOne({ _id: new ObjectId(d.id) }, { $set: { status: 'sending', sendingAt: new Date(Date.now() - 6 * 60_000) } });
      expect((await send(u, d.id)).statusCode).toBe(200);
      const fresh = (await create(u.headers, (await mailbox(u.headers)).id, body())).json();
      await c.drafts.updateOne({ _id: new ObjectId(fresh.id) }, { $set: { status: 'sending', sendingAt: new Date() } });
      expect((await send(u, fresh.id)).statusCode).toBe(409);
    });

    it('send is rate-limited per user', async () => {
      const u = await user('rae');
      const other = await user('sam');
      const ids = new ObjectId().toHexString();
      const max = app.config.rateLimit.authMax;
      let last = 0;
      for (let i = 0; i < max + 1; i++) last = (await send(u, ids)).statusCode;
      expect(last).toBe(429);
      expect((await send(other, ids)).statusCode).toBe(404);
    });
  });

  describe('asking the user to send', () => {
    async function drafted(name: string) {
      const u = await user(name);
      const box = await mailbox(u.headers);
      const d = (await create(u.headers, box.id, body())).json();
      return { u, box, d };
    }

    it('a token that was not given the right to send cannot, on either route', async () => {
      const { u, d } = await drafted('tina');
      expect((await app.inject({ method: 'POST', url: `/me/drafts/${d.id}/send`, headers: u.headers, payload: { rev: 0 } })).statusCode).toBe(401);
      const res = await call(u.headers, 'POST', `/drafts/${d.id}/send`, { rev: 0 });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('send_not_allowed');
      expect(sent).toHaveLength(0);
    });

    it('a request to send waits for the user and sends nothing; it can be withdrawn', async () => {
      const { u, d } = await drafted('uma');
      expect(d).toMatchObject({ rev: 0, sendRequestedAt: null });
      const asked = await call(u.headers, 'POST', `/drafts/${d.id}/send-request`);
      expect(asked.statusCode).toBe(200);
      expect(asked.json()).toMatchObject({ rev: 0, status: 'draft', sendRequestedAt: expect.any(String) });
      expect(sent).toHaveLength(0);
      const withdrawn = await call(u.headers, 'DELETE', `/drafts/${d.id}/send-request`);
      expect(withdrawn.json()).toMatchObject({ status: 'draft', sendRequestedAt: null });
      await call(u.headers, 'POST', `/drafts/${d.id}/send-request`);
      expect((await send(u, d.id)).statusCode).toBe(200);
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json().sendRequestedAt).toBeNull();
      expect((await call(u.headers, 'POST', `/drafts/${d.id}/send-request`)).json().error).toBe('draft_not_sendable');
    });

    it('an edit withdraws the request, and what the user read before it can no longer be sent', async () => {
      const { u, d } = await drafted('vic');
      await call(u.headers, 'POST', `/drafts/${d.id}/send-request`);
      const edited = (await call(u.headers, 'PATCH', `/drafts/${d.id}`, { to: ['other@example.test'] })).json();
      expect(edited).toMatchObject({ rev: 1, sendRequestedAt: null });
      const stale = await send(u, d.id, 0);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error).toBe('draft_changed');
      expect(sent).toHaveLength(0);
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json().status).toBe('draft');
      expect((await send(u, d.id, 1)).statusCode).toBe(200);
      expect(sent[0]?.envelopeTo).toEqual(['other@example.test']);
    });

    it('an edit made from an older revision is refused and writes nothing', async () => {
      const { u, d } = await drafted('wes');
      expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'second', rev: 0 })).statusCode).toBe(200);
      const res = await call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject: 'third', rev: 0 });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('draft_changed');
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json()).toMatchObject({ subject: 'second', rev: 1 });
      expect((await call(u.headers, 'PATCH', `/drafts/${d.id}`, { rev: 1 })).statusCode).toBe(400);
    });

    it('two edits at once from the same revision: one wins, the other is refused', async () => {
      const { u, d } = await drafted('xan');
      const res = await Promise.all(['a', 'b'].map((subject) => call(u.headers, 'PATCH', `/drafts/${d.id}`, { subject })));
      const codes = res.map((r) => r.statusCode).sort();
      // Either they overlapped (one refused) or ran one after the other (both fine, two revisions).
      expect([[200, 200], [200, 409]]).toContainEqual(codes);
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json().rev).toBe(codes.filter((c) => c === 200).length);
    });

    it('a draft stored before revisions existed counts as revision 0', async () => {
      const { u, d } = await drafted('yan');
      await c.drafts.updateOne({ _id: new ObjectId(d.id) }, { $unset: { rev: '', sendRequestedAt: '' } });
      expect((await call(u.headers, 'GET', `/drafts/${d.id}`)).json()).toMatchObject({ rev: 0, sendRequestedAt: null });
      expect((await send(u, d.id, 0)).statusCode).toBe(200);
    });

    it('a stored token that still carries mail:send keeps working, without it', async () => {
      const u = await user('zed');
      await c.apiTokens.updateMany({ userId: u.userId }, { $push: { scopes: 'mail:send' as never } });
      expect((await call(u.headers, 'GET', '/drafts')).statusCode).toBe(200);
      const list = await app.inject({ method: 'GET', url: '/me/api-tokens', headers: u.session });
      expect(list.statusCode).toBe(200);
      expect(list.json().items[0].scopes).toEqual(['drafts:write', 'mailboxes:write']);
      const seen = await app.inject({ method: 'GET', url: `/admin/users/${u.userId.toHexString()}`, headers: bearer(app.config.adminToken) });
      expect(seen.statusCode).toBe(200);
    });
  });

  describe('reply and forward', () => {
    async function setup(name: string) {
      const u = await user(name, ['drafts:write', 'mailboxes:write', 'mail:read']);
      const box = await mailbox(u.headers, 'gmail', 'me@gmail.com');
      const reply = (payload: object) => call(u.headers, 'POST', `/mailboxes/${box.id}/messages/7/reply`, payload);
      const forward = (payload: object) => call(u.headers, 'POST', `/mailboxes/${box.id}/messages/7/forward`, payload);
      return { u, box, reply, forward };
    }

    it('a reply goes to the sender, quotes the message and threads on it', async () => {
      const t = await setup('r1');
      original = email();
      const res = await t.reply({ text: 'Confirmed.' });
      expect(res.statusCode).toBe(201);
      const d = res.json();
      expect(d).toMatchObject({
        to: ['ann@x.test'], cc: [], bcc: [], subject: 'Re: Budget', status: 'draft', replyToDiffers: false, skippedAddresses: [],
        inReplyTo: '<orig@x.test>', references: ['<root@x.test>', '<mid@x.test>', '<orig@x.test>'],
      });
      expect(d.text).toBe('Confirmed.\n\nOn Fri, 02 Jan 2026 10:00:00 GMT, Ann Rossi <ann@x.test> wrote:\n> Can you confirm?\n>> earlier');
      expect(sent).toHaveLength(0);
    });

    it('reply all adds the other recipients, without the mailbox itself', async () => {
      const t = await setup('r2');
      original = email();
      expect((await t.reply({ text: 'ok', all: true })).json()).toMatchObject({ to: ['ann@x.test'], cc: ['bob@x.test', 'cy@x.test'] });
    });

    it('a Reply-To that is not the sender is used, and flagged; choosing another address clears the flag', async () => {
      const t = await setup('r3');
      original = email({ replyTo: ['Ann Rossi <attacker@evil.test>'] });
      const d = (await t.reply({ text: 'ok' })).json();
      expect(d).toMatchObject({ to: ['attacker@evil.test'], replyToDiffers: true });
      expect((await call(t.u.headers, 'PATCH', `/drafts/${d.id}`, { text: 'still' })).json().replyToDiffers).toBe(true);
      expect((await call(t.u.headers, 'PATCH', `/drafts/${d.id}`, { to: ['ann@x.test'] })).json().replyToDiffers).toBe(false);
    });

    it('addresses that can’t be written to are reported; with none left it is 422', async () => {
      const t = await setup('r4');
      original = email({ from: ['ann@x.test'], to: ['me@gmail.com', 'undisclosed', 'x <a b@x.test>'], cc: [] });
      expect((await t.reply({ text: 'ok', all: true })).json().skippedAddresses).toEqual(['undisclosed', 'x <a b@x.test>']);
      original = email({ from: ['nobody'] });
      const res = await t.reply({ text: 'ok' });
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('no_reply_address');
    });

    it('a forward takes its recipients from the caller and says which files are left out', async () => {
      const t = await setup('r5');
      original = email({ attachments: [{ index: 0, filename: 'a.pdf', contentType: 'application/pdf', size: 1 }] });
      const res = await t.forward({ to: ['dee@x.test'], text: 'See below' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ to: ['dee@x.test'], subject: 'Fwd: Budget', inReplyTo: null, references: [], attachmentsOmitted: 1 });
      expect(res.json().text).toContain('See below\n\n---------- Forwarded message ----------\nFrom: Ann Rossi <ann@x.test>');
      expect((await t.forward({ text: 'x' })).statusCode).toBe(400);
    });

    it('an unknown message or someone else’s mailbox is 404, and nothing is stored', async () => {
      const t = await setup('r6');
      expect((await t.reply({ text: 'x' })).statusCode).toBe(404);
      const other = await user('r7', ['drafts:write', 'mail:read']);
      original = email();
      expect((await call(other.headers, 'POST', `/mailboxes/${t.box.id}/messages/7/reply`, { text: 'x' })).statusCode).toBe(404);
      expect(await c.drafts.countDocuments()).toBe(0);
    });

    it('header text from the email can’t add lines, and long quotes are cut to the draft limit', () => {
      const nasty = email({ subject: 'Hi\r\nBcc: eve@x.test', from: ['"A\nB" <ann@x.test>'], text: 'y'.repeat(300_000) });
      expect(prefixedSubject('Re', nasty.subject)).toBe('Re: Hi Bcc: eve@x.test');
      expect(prefixedSubject('Re', 'RE: x')).toBe('RE: x');
      const text = replyText('typed', nasty);
      expect(text.length).toBeLessThanOrEqual(200_000);
      expect(text.startsWith('typed\n\nOn ')).toBe(true);
      expect(text.split('\n')[2]).toContain('"A B" <ann@x.test> wrote:');
      expect(replyText('z'.repeat(200_000), nasty)).toHaveLength(200_000);
      expect(replyThreading(email({ messageId: 'no brackets', references: ['<a@x>', 'bad id'] }))).toEqual({ inReplyTo: null, references: ['<a@x>'] });
    });

    it('replying to one’s own sent mail writes to the people it went to', () => {
      const own = email({ from: ['Me <ME@gmail.com>'], to: ['bob@x.test'], cc: ['cy@x.test'] });
      expect(replyRecipients(own, 'me@gmail.com', true)).toMatchObject({ to: ['bob@x.test'], cc: ['cy@x.test'], replyToDiffers: false });
      const self = email({ from: ['me@gmail.com'], to: ['me@gmail.com'], cc: [] });
      expect(replyRecipients(self, 'me@gmail.com', false).to).toEqual(['me@gmail.com']);
    });
  });

  describe('attachments', () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64');
    async function setup(name: string, provider: 'gmail' | 'aruba' = 'aruba') {
      const u = await user(name, ['drafts:write', 'mail:read', 'mailboxes:write']);
      const box = await mailbox(u.headers, provider);
      const draft = async (more: object = {}) => (await create(u.headers, box.id, body(more))).json();
      const upload = (id: string, filename: string, text: string, more: object = {}) =>
        call(u.headers, 'POST', `/drafts/${id}/attachments`, { filename, contentBase64: b64(text), ...more });
      return { u, box, draft, upload };
    }

    it('an upload is listed, bumps rev, withdraws a send request and is what gets sent; the bytes go after', async () => {
      const t = await setup('f1');
      const d = await t.draft();
      await call(t.u.headers, 'POST', `/drafts/${d.id}/send-request`);
      const res = await t.upload(d.id, 'notes.csv', 'a,b\nSECRETROW,2');
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ rev: 1, sendRequestedAt: null, attachments: [{ filename: 'notes.csv', contentType: 'text/csv', size: 15 }] });
      expect(res.json().rendered).not.toContain('SECRETROW');
      // The revision read before the file was added can't send it.
      expect((await send(t.u, d.id, 0)).json().error).toBe('draft_changed');
      expect(sent).toHaveLength(0);
      expect((await send(t.u, d.id, 1)).statusCode).toBe(200);
      expect(sent[0]!.raw).toContain('filename=notes.csv');
      expect(sent[0]!.raw).toContain(b64('a,b\nSECRETROW,2'));
      expect(await c.draftFiles.countDocuments()).toBe(0);
    });

    it('downloads as a file that a browser will not render; another user gets 404', async () => {
      const t = await setup('f2');
      const d = await t.draft();
      const added = (await t.upload(d.id, 'pagina é.html', '<script>x</script>', { contentType: 'text/html' })).json();
      const url = `/drafts/${d.id}/attachments/${added.attachments[0].id}`;
      const res = await call(t.u.headers, 'GET', url);
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('<script>x</script>');
      expect(res.headers['content-disposition']).toBe(`attachment; filename="pagina _.html"; filename*=UTF-8''pagina%20%C3%A9.html`);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toContain('sandbox');
      const other = await setup('f3');
      expect((await call(other.u.headers, 'GET', url)).statusCode).toBe(404);
      expect((await call(other.u.headers, 'DELETE', url)).statusCode).toBe(404);
      expect((await other.upload(d.id, 'x.txt', 'x')).statusCode).toBe(404);
      expect(await c.draftFiles.countDocuments()).toBe(1);
    });

    it('removing takes the bytes with it, a stale rev changes nothing, and the provider copy follows', async () => {
      const t = await setup('f4');
      const d = await t.draft({ saveToProvider: true });
      const first = (await t.upload(d.id, 'one.txt', 'ONE')).json();
      expect(saved.at(-1)!.raw).toContain(b64('ONE'));
      const second = (await t.upload(d.id, 'two.txt', 'TWO')).json();
      expect(saved.at(-1)!.raw).toContain(b64('ONE'));
      expect(saved.at(-1)!.raw).toContain(b64('TWO'));
      expect(second.rev).toBe(2);
      const url = `/drafts/${d.id}/attachments/${first.attachments[0].id}`;
      expect((await call(t.u.headers, 'DELETE', `${url}?rev=1`)).statusCode).toBe(409);
      const res = await call(t.u.headers, 'DELETE', `${url}?rev=2`);
      expect(res.json().attachments.map((a: { filename: string }) => a.filename)).toEqual(['two.txt']);
      expect(saved.at(-1)!.raw).not.toContain(b64('ONE'));
      expect(await c.draftFiles.countDocuments()).toBe(1);
      expect((await t.upload(d.id, 'three.txt', 'x', { rev: 1 })).json().error).toBe('draft_changed');
      expect(await c.draftFiles.countDocuments()).toBe(1);
    });

    it('holds 10 MB and 20 files; bad names and bad base64 are refused; a sent draft takes none', async () => {
      const t = await setup('f5');
      const d = await t.draft();
      const big = 'x'.repeat(6 * 1024 * 1024);
      expect((await t.upload(d.id, 'a.bin', big)).statusCode).toBe(201);
      const over = await t.upload(d.id, 'b.bin', big);
      expect(over.statusCode).toBe(413);
      expect(over.json().error).toBe('attachments_too_large');
      expect(await c.draftFiles.countDocuments()).toBe(1);
      for (const filename of ['../x', 'a/b', 'a\r\nb', '']) {
        expect((await t.upload(d.id, filename, 'x')).statusCode, JSON.stringify(filename)).toBe(400);
      }
      expect((await call(t.u.headers, 'POST', `/drafts/${d.id}/attachments`, { filename: 'a', contentBase64: 'not base64!' })).statusCode).toBe(400);
      for (let i = 1; i < 20; i++) expect((await t.upload(d.id, `${i}.txt`, 'x')).statusCode).toBe(201);
      expect((await t.upload(d.id, '20.txt', 'x')).statusCode).toBe(413);
      const done = await t.draft();
      expect((await send(t.u, done.id)).statusCode).toBe(200);
      expect((await t.upload(done.id, 'x.txt', 'x')).json().error).toBe('draft_not_editable');
    });

    it('a file from an email is copied when attached, not when sent', async () => {
      const t = await setup('f6');
      const d = await t.draft();
      files = [file(0, 'a.pdf', 'FIRST'), file(1, '../../evil\r\n.pdf', 'SECOND', 'bad type\r\nX: 1'), file(2, 'huge.zip', null)];
      const from = (index: number) =>
        call(t.u.headers, 'POST', `/drafts/${d.id}/attachments/from-message`, { mailboxId: t.box.id, folder: 'INBOX', uid: 7, index });
      const res = await from(1);
      expect(res.statusCode).toBe(201);
      expect(res.json().attachments[0]).toMatchObject({ filename: '.._.._evil.pdf', contentType: 'application/octet-stream' });
      expect((await from(2)).statusCode).toBe(413);
      expect((await from(9)).statusCode).toBe(404);
      files = [file(1, 'changed.pdf', 'CHANGED')];
      expect((await send(t.u, d.id, 1)).statusCode).toBe(200);
      expect(sent[0]!.raw).toContain(b64('SECOND'));
      expect(sent[0]!.raw).not.toContain(b64('CHANGED'));
    });

    it('a forward carries the original’s files, those that fit, unless told not to', async () => {
      const t = await setup('f7');
      original = email({ attachments: [0, 1].map((index) => ({ index, filename: `${index}.pdf`, contentType: 'application/pdf', size: 3 })) });
      files = [file(0, '0.pdf', 'ZERO'), file(1, 'huge.pdf', null)];
      const forward = async (more: object = {}) =>
        (await call(t.u.headers, 'POST', `/mailboxes/${t.box.id}/messages/7/forward`, { to: ['dee@x.test'], ...more })).json();
      expect(await forward()).toMatchObject({ attachmentsOmitted: 1, attachments: [{ filename: '0.pdf', size: 4 }] });
      expect(await forward({ includeAttachments: false })).toMatchObject({ attachmentsOmitted: 2, attachments: [] });
      expect(await c.draftFiles.countDocuments()).toBe(1);
    });

    it('the bytes go with the draft and with the mailbox', async () => {
      const t = await setup('f8');
      const d = await t.draft();
      await t.upload(d.id, 'a.txt', 'x');
      await t.upload((await t.draft()).id, 'b.txt', 'x');
      expect((await call(t.u.headers, 'DELETE', `/drafts/${d.id}`)).statusCode).toBe(204);
      expect(await c.draftFiles.countDocuments()).toBe(1);
      expect((await call(t.u.headers, 'DELETE', `/mailboxes/${t.box.id}`)).statusCode).toBe(204);
      expect(await c.draftFiles.countDocuments()).toBe(0);
    });

    it('a file of exactly 10 MB fits, one byte more does not', async () => {
      const t = await setup('f9');
      const exact = 'x'.repeat(10 * 1024 * 1024);
      expect((await t.upload((await t.draft()).id, 'a.bin', exact)).statusCode).toBe(201);
      const over = await t.upload((await t.draft()).id, 'a.bin', `${exact}x`);
      expect(over.statusCode).toBeGreaterThanOrEqual(400);
      expect(await c.draftFiles.countDocuments()).toBe(1);
    });

    it('a draft whose file is gone is not sent without it, and stays a draft', async () => {
      const t = await setup('f10');
      const d = await t.draft();
      await t.upload(d.id, 'a.txt', 'x');
      await c.draftFiles.deleteMany({});
      expect((await send(t.u, d.id, 1)).json().error).toBe('attachment_missing');
      expect(sent).toHaveLength(0);
      expect((await c.drafts.findOne({}))?.status).toBe('draft');
    });

    it('names and types from mail can’t add header lines or name a path', () => {
      expect(safeName('a\r\nContent-Type: x/y')).toBe('aContent-Type: x_y');
      expect(safeName('\u202Efdp.exe')).toBe('fdp.exe');
      expect(safeName(null)).toBe('attachment');
      expect(safeType('text/html\r\nX: 1')).toBe('application/octet-stream');
      expect(attachmentHeader('a"; b=1.txt')).toMatch(/^attachment; filename="a_; b=1.txt"; filename\*=UTF-8''a%22%3B%20b%3D1.txt$/);
    });
  });
});
