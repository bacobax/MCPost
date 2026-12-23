import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ImapFlow } from 'imapflow';
import { ObjectId } from 'mongodb';
import { collections } from '../src/db/collections.js';
import { AppError } from '../src/lib/errors.js';
import { sessionFor, type ThreadSession, type ThreadSource } from '../src/services/thread-source.js';
import { MAX_THREAD_MESSAGES } from '../src/services/threads.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser } from './helpers.js';

/** Thread tracking — SPEC §6. The IMAP operations are faked: no socket is opened. */

interface Mail {
  folder: string;
  uid: number;
  id: string | null;
  irt?: string;
  refs?: string[];
  gm?: string;
  draft?: boolean;
  subject?: string;
  from?: string;
  to?: string;
  date?: string;
}

const ALL = '[Gmail]/All Mail';
const SENT = 'INBOX.Sent';
/** Larger than Number.MAX_SAFE_INTEGER, like a real X-GM-THRID. */
const GM = '1790000000000000123';

describe('threads', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  let mails: Mail[] = [];
  let folders: { all: string | null; sent: string | null } = { all: null, sent: SENT };
  let opens = 0;
  let failWith: AppError | null = null;
  let refuseHeaderSearch = false;
  /** Runs once while the bodies are being downloaded: what happens to the server during a backfill. */
  let during: (() => Promise<unknown>) | null = null;
  const searched: Array<{ folder: string; by: 'ids' | 'gm' }> = [];

  const inFolder = (folder: string, uids: number[]) => mails.filter((m) => m.folder === folder && uids.includes(m.uid));
  const session: ThreadSession = {
    async folders() {
      return folders;
    },
    async state() {
      return { uidValidity: '1', uidNext: 1000 };
    },
    async searchByMessageId(folder, id) {
      return mails.filter((m) => m.folder === folder && m.id?.includes(id)).map((m) => m.uid);
    },
    async searchByIds(folder, ids) {
      if (refuseHeaderSearch) throw new AppError(502, 'mail_server_unreachable', 'refused', { protocol: 'imap' });
      searched.push({ folder, by: 'ids' });
      // Like IMAP HEADER search: a substring match.
      return mails
        .filter((m) => m.folder === folder && ids.some((id) => [m.id, m.irt, ...(m.refs ?? [])].some((v) => v?.includes(id))))
        .map((m) => m.uid);
    },
    async searchByGmThread(folder, gm) {
      searched.push({ folder, by: 'gm' });
      return mails.filter((m) => m.folder === folder && m.gm === gm).map((m) => m.uid);
    },
    async headers(folder, uids) {
      return inFolder(folder, uids).map((m) => ({
        uid: m.uid,
        messageId: m.id,
        inReplyTo: m.irt ?? null,
        references: m.refs ?? [],
        gmThreadId: m.gm ?? null,
        draft: m.draft ?? false,
        date: new Date(m.date ?? '2026-01-01T00:00:00Z'),
      }));
    },
    async contents(folder, uids) {
      const hook = during;
      during = null;
      await hook?.();
      return inFolder(folder, uids).map((m) => ({
        uid: m.uid,
        from: [m.from ?? 'Ann <ann@x.test>'],
        to: [m.to ?? 'bob@x.test'],
        cc: [],
        date: new Date(m.date ?? '2026-01-01T00:00:00Z'),
        subject: m.subject ?? 'Plans',
        text: `text of ${m.id}`,
      }));
    },
  };
  const source: ThreadSource = {
    async open(_access, fn) {
      opens++;
      if (failWith) throw failWith;
      return fn(session);
    },
  };

  beforeAll(async () => {
    app = await buildTestApp({}, { threadSource: source, mailVerifier: async () => {} });
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    mails = [];
    folders = { all: null, sent: SENT };
    opens = 0;
    failWith = null;
    refuseHeaderSearch = false;
    during = null;
    searched.length = 0;
    await Promise.all(
      [c.users, c.apiTokens, c.mailboxes, c.threads, c.threadMessages].map((col) => col.deleteMany({})),
    );
  });

  async function user(name: string) {
    const userId = await seedUser(app, name);
    const { token } = await seedApiToken(app, userId, ['threads:read', 'threads:write', 'mailboxes:write']);
    return { userId, headers: bearer(token) };
  }
  async function mailbox(h: Record<string, string>, provider: 'gmail' | 'aruba' = 'aruba') {
    const address = `${new ObjectId().toHexString().slice(-10)}@${provider === 'gmail' ? 'gmail.com' : 'aruba.it'}`;
    const r = await app.inject({ method: 'POST', url: '/mailboxes', headers: h, payload: { provider, address, appPassword: 'pw' } });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }
  const track = (h: Record<string, string>, mailboxId: string, messageId: string) =>
    app.inject({ method: 'POST', url: '/threads', headers: h, payload: { mailboxId, messageId } });
  const call = (h: Record<string, string>, method: 'GET' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: h, ...(payload ? { payload } : {}) });
  const ids = async (h: Record<string, string>, id: string) =>
    (await call(h, 'GET', `/threads/${id}`)).json().messages.map((m: { messageId: string }) => m.messageId);

  async function reader(name: string) {
    const userId = await seedUser(app, name);
    const { token } = await seedApiToken(app, userId, ['mail:read', 'mailboxes:write']);
    return bearer(token);
  }
  const conversationOf = (h: Record<string, string>, box: string, uid: number, query = '') =>
    app.inject({ method: 'GET', url: `/mailboxes/${box}/messages/${uid}/conversation${query}`, headers: h });

  it('reads the conversation around a message, oldest first, and stores nothing', async () => {
    const h = await reader('conv');
    const box = await mailbox(h);
    mails = [...conversation()];
    const res = await conversationOf(h, box, 1);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.messages.map((m: { messageId: string }) => m.messageId).slice(0, 2)).toEqual(['<1@x>', '<reply@x>']);
    expect(body.total).toBe(body.messages.length);
    expect(body.messages[1]).toMatchObject({ folder: SENT, uid: 1, inReplyTo: '<1@x>', text: 'text of <reply@x>' });
    expect(await c.threads.countDocuments()).toBe(0);
    expect(await c.threadMessages.countDocuments()).toBe(0);
  });

  it('a conversation is cut to the newest, keeping the message asked about; a folder outside INBOX and Sent is walked too', async () => {
    const h = await reader('conv2');
    const box = await mailbox(h);
    mails = [
      { folder: 'Archive', uid: 5, id: '<root@x>', date: '2026-01-01T00:00:00Z' },
      { folder: 'INBOX', uid: 6, id: '<r1@x>', irt: '<root@x>', date: '2026-01-02T00:00:00Z' },
      { folder: 'INBOX', uid: 7, id: '<r2@x>', irt: '<root@x>', date: '2026-01-03T00:00:00Z' },
    ];
    const res = await conversationOf(h, box, 5, '?folder=Archive&limit=2');
    expect(res.json()).toMatchObject({ total: 3 });
    expect(res.json().messages.map((m: { messageId: string }) => m.messageId)).toEqual(['<root@x>', '<r2@x>']);
  });

  it('a message with no Message-ID comes back alone; an unknown uid is 404', async () => {
    const h = await reader('conv3');
    const box = await mailbox(h);
    mails = [{ folder: 'INBOX', uid: 50, id: null }, ...conversation()];
    expect((await conversationOf(h, box, 50)).json()).toMatchObject({ total: 1, messages: [{ uid: 50, messageId: null }] });
    expect((await conversationOf(h, box, 999)).statusCode).toBe(404);
  });

  /** root → reply (sent) → answer, plus traps: same subject, near-miss id, a draft. */
  const conversation = (): Mail[] => [
    { folder: 'INBOX', uid: 1, id: '<1@x>', date: '2026-01-01T10:00:00Z' },
    { folder: SENT, uid: 1, id: '<reply@x>', irt: '<1@x>', refs: ['<1@x>'], date: '2026-01-02T10:00:00Z', from: 'Bob <bob@x.test>', to: 'ann@x.test' },
    { folder: 'INBOX', uid: 2, id: '<answer@x>', irt: '<reply@x>', refs: ['<1@x>', '<reply@x>'], date: '2026-01-03T10:00:00Z' },
    { folder: 'INBOX', uid: 3, id: '<other@x>', subject: 'Plans' }, // same subject, no link
    { folder: 'INBOX', uid: 4, id: '<z<1@x>' }, // contains "<1@x>" as a substring only
    { folder: 'INBOX', uid: 5, id: '<y@x>', irt: '<z<1@x>' },
    { folder: 'INBOX', uid: 6, id: '<draft@x>', irt: '<1@x>', draft: true },
  ];

  describe('POST /threads (header walk)', () => {
    it.each(['<1@x>', '<reply@x>', '<answer@x>'])('flagging %s finds the whole conversation, oldest first, and nothing else', async (flagged) => {
      mails = conversation();
      const u = await user('a');
      const box = await mailbox(u.headers);
      const res = await track(u.headers, box, flagged);
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({
        id: expect.stringMatching(/^[a-f0-9]{24}$/),
        mailboxId: box,
        subject: 'Plans',
        participants: ['Ann <ann@x.test>', 'bob@x.test'],
        status: 'active',
        unread: false,
        messageCount: 3,
        lastActivityAt: '2026-01-03T10:00:00.000Z',
      });
      expect(await ids(u.headers, res.json().id)).toEqual(['<1@x>', '<reply@x>', '<answer@x>']);
      expect(opens).toBe(1);
    });

    it('follows a chain of In-Reply-To only, over several rounds, in both directions', async () => {
      mails = [1, 2, 3, 4, 5].map((n) => ({
        folder: 'INBOX',
        uid: n,
        id: `<m${n}@x>`,
        date: `2026-01-0${n}T00:00:00Z`,
        ...(n > 1 ? { irt: `<m${n - 1}@x>` } : {}),
      }));
      const u = await user('b');
      const res = await track(u.headers, await mailbox(u.headers), '<m3@x>');
      expect(await ids(u.headers, res.json().id)).toEqual(['<m1@x>', '<m2@x>', '<m3@x>', '<m4@x>', '<m5@x>']);
    });

    it('counts a message present in INBOX and Sent once', async () => {
      mails = [
        { folder: 'INBOX', uid: 1, id: '<self@x>' },
        { folder: SENT, uid: 9, id: '<self@x>' },
      ];
      const u = await user('c');
      const res = await track(u.headers, await mailbox(u.headers), '<self@x>');
      expect(res.json().messageCount).toBe(1);
    });

    it('works without a Sent folder', async () => {
      folders = { all: null, sent: null };
      mails = conversation();
      const u = await user('d');
      const res = await track(u.headers, await mailbox(u.headers), '<1@x>');
      expect(res.statusCode).toBe(201);
      expect(searched.every((s) => s.folder === 'INBOX')).toBe(true);
    });

    it('keeps at most the limit, with the flagged message among them', async () => {
      mails = Array.from({ length: MAX_THREAD_MESSAGES + 50 }, (_, n) => ({
        folder: 'INBOX',
        uid: n + 1,
        id: `<n${n}@x>`,
        ...(n > 0 ? { refs: ['<n0@x>'] } : {}),
      }));
      const u = await user('e');
      const res = await track(u.headers, await mailbox(u.headers), '<n0@x>');
      expect(res.json().messageCount).toBe(MAX_THREAD_MESSAGES);
      expect(await ids(u.headers, res.json().id)).toContain('<n0@x>');
    });

    it('a message that is not there → 404, also when only replies to it are; nothing is stored', async () => {
      mails = [{ folder: 'INBOX', uid: 1, id: '<child@x>', irt: '<gone@x>' }];
      const u = await user('f');
      const box = await mailbox(u.headers);
      for (const id of ['<gone@x>', '<never@x>']) {
        expect((await track(u.headers, box, id)).statusCode).toBe(404);
      }
      expect(await c.threads.countDocuments()).toBe(0);
      expect(await c.threadMessages.countDocuments()).toBe(0);
    });

    it('a provider failure passes through and stores nothing', async () => {
      const u = await user('g');
      const box = await mailbox(u.headers);
      failWith = new AppError(502, 'mail_server_unreachable', 'down', { protocol: 'imap' });
      expect((await track(u.headers, box, '<1@x>')).statusCode).toBe(502);
      expect(await c.threads.countDocuments()).toBe(0);
    });

    it('rejects ids that could change the IMAP search, and other bad input: 400', async () => {
      const u = await user('h');
      const box = await mailbox(u.headers);
      for (const messageId of ['1@x', '<a b@x>', '<a"@x>', '<a\\@x>', '<a@x>\r\nA1 DELETE', `<${'a'.repeat(501)}>`, '']) {
        expect((await track(u.headers, box, messageId)).statusCode, messageId).toBe(400);
      }
      const post = (payload: object) => app.inject({ method: 'POST', url: '/threads', headers: u.headers, payload });
      expect((await post({ mailboxId: 'nope', messageId: '<a@x>' })).statusCode).toBe(400);
      expect((await post({ mailboxId: box, messageId: '<a@x>', userId: 'x' })).statusCode).toBe(400);
      expect(opens).toBe(0);
    });
  });

  describe('Gmail', () => {
    const gmail = (): Mail[] => [
      { folder: ALL, uid: 1, id: '<g1@x>', gm: GM, date: '2026-02-01T00:00:00Z' },
      // Linked by Gmail's thread id alone: no In-Reply-To or References.
      { folder: ALL, uid: 2, id: '<g2@x>', gm: GM, date: '2026-02-02T00:00:00Z' },
      { folder: ALL, uid: 3, id: '<g3@x>', gm: GM, draft: true },
      { folder: ALL, uid: 4, id: '<else@x>', gm: '42' },
    ];

    it('takes the conversation from X-GM-THRID in All Mail', async () => {
      folders = { all: ALL, sent: '[Gmail]/Sent Mail' };
      mails = gmail();
      const u = await user('i');
      const box = await mailbox(u.headers, 'gmail');
      const res = await track(u.headers, box, '<g2@x>');
      expect(res.statusCode).toBe(201);
      expect(await ids(u.headers, res.json().id)).toEqual(['<g1@x>', '<g2@x>']);
      expect((await c.threads.findOne({}))?.gmThreadId).toBe(GM);
      expect(searched.every((s) => s.folder === ALL)).toBe(true);
      expect((await track(u.headers, box, '<g1@x>')).statusCode).toBe(200);
    });

    /** A reply Gmail filed under another thread id (a changed subject, say) that still references the first. */
    const split = (): Mail[] => [
      { folder: ALL, uid: 1, id: '<a1@x>', gm: '1', date: '2026-02-01T00:00:00Z' },
      { folder: ALL, uid: 2, id: '<b1@x>', gm: '2', refs: ['<a1@x>'], irt: '<a1@x>', date: '2026-02-02T00:00:00Z' },
      { folder: ALL, uid: 3, id: '<b2@x>', gm: '2', date: '2026-02-03T00:00:00Z' },
    ];

    it.each([
      ['<a1@x>', '<b1@x>'],
      ['<b1@x>', '<a1@x>'],
    ])('joins messages linked by headers across Gmail threads (flag %s, then %s): one thread holding both', async (first, second) => {
      folders = { all: ALL, sent: null };
      mails = split();
      const u = await user('split');
      const box = await mailbox(u.headers, 'gmail');
      const a = await track(u.headers, box, first);
      expect(a.statusCode).toBe(201);
      const b = await track(u.headers, box, second);
      expect(b.statusCode).toBe(200);
      expect(b.json().id).toBe(a.json().id);
      expect(await ids(u.headers, a.json().id)).toEqual(expect.arrayContaining(['<a1@x>', '<b1@x>']));
    });

    it('keeps the thread-id result if the server refuses the header search', async () => {
      folders = { all: ALL, sent: null };
      mails = gmail();
      refuseHeaderSearch = true;
      const u = await user('refused');
      const res = await track(u.headers, await mailbox(u.headers, 'gmail'), '<g1@x>');
      expect(res.statusCode).toBe(201);
      expect(res.json().messageCount).toBe(2);
    });

    it('with All Mail hidden from IMAP, falls back to walking INBOX and Sent', async () => {
      folders = { all: null, sent: SENT };
      mails = conversation();
      const u = await user('j');
      const res = await track(u.headers, await mailbox(u.headers, 'gmail'), '<1@x>');
      expect(res.json().messageCount).toBe(3);
      expect(searched.some((s) => s.by === 'gm')).toBe(false);
    });

    it('other providers never use All Mail, even if the server offers one', async () => {
      folders = { all: ALL, sent: SENT };
      mails = conversation();
      const u = await user('k');
      await track(u.headers, await mailbox(u.headers, 'aruba'), '<1@x>');
      expect(searched.some((s) => s.folder === ALL)).toBe(false);
    });
  });

  describe('already tracked', () => {
    it('any message of a tracked conversation → 200 with the same thread, without logging in again', async () => {
      mails = conversation();
      const u = await user('l');
      const box = await mailbox(u.headers);
      const first = await track(u.headers, box, '<reply@x>');
      for (const id of ['<reply@x>', '<1@x>', '<answer@x>']) {
        const res = await track(u.headers, box, id);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual(first.json());
      }
      expect(opens).toBe(1);
      expect(await c.threads.countDocuments()).toBe(1);
    });

    it('requests racing for one conversation make one thread, with no leftover messages', async () => {
      mails = conversation();
      const u = await user('m');
      const box = await mailbox(u.headers);
      const res = await Promise.all(['<1@x>', '<reply@x>', '<answer@x>'].map((id) => track(u.headers, box, id)));
      expect(res.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
      expect(new Set(res.map((r) => r.json().id)).size).toBe(1);
      expect(await c.threads.countDocuments()).toBe(1);
      expect(await c.threadMessages.countDocuments()).toBe(3);
    });

    it('the same conversation can be tracked in two mailboxes', async () => {
      mails = conversation();
      const u = await user('n');
      expect((await track(u.headers, await mailbox(u.headers), '<1@x>')).statusCode).toBe(201);
      expect((await track(u.headers, await mailbox(u.headers), '<1@x>')).statusCode).toBe(201);
    });
  });

  describe('ownership', () => {
    it('another user’s mailbox is 404 without a login, and their threads are invisible', async () => {
      mails = conversation();
      const alice = await user('alice');
      const mallory = await user('mallory');
      const box = await mailbox(alice.headers);
      const { id } = (await track(alice.headers, box, '<1@x>')).json();
      opens = 0;
      expect((await track(mallory.headers, box, '<1@x>')).statusCode).toBe(404);
      expect((await track(mallory.headers, box, '<other@x>')).statusCode).toBe(404);
      expect(opens).toBe(0);
      expect((await call(mallory.headers, 'GET', `/threads/${id}`)).statusCode).toBe(404);
      expect((await call(mallory.headers, 'PATCH', `/threads/${id}`, { status: 'paused' })).statusCode).toBe(404);
      expect((await call(mallory.headers, 'DELETE', `/threads/${id}`)).statusCode).toBe(404);
      expect((await call(mallory.headers, 'GET', '/threads')).json()).toEqual({ items: [] });
      expect((await call(mallory.headers, 'GET', `/threads?mailboxId=${box}`)).json()).toEqual({ items: [] });
      expect((await call(alice.headers, 'GET', `/threads/${id}`)).json()).toMatchObject({ status: 'active', messageCount: 3 });
    });
  });

  it('a mailbox removed while its conversation is being fetched leaves nothing behind: 404', async () => {
    mails = conversation();
    const u = await user('gone');
    const box = await mailbox(u.headers);
    during = () => call(u.headers, 'DELETE', `/mailboxes/${box}`);
    expect((await track(u.headers, box, '<1@x>')).statusCode).toBe(404);
    expect(await c.mailboxes.countDocuments()).toBe(0);
    expect(await c.threads.countDocuments()).toBe(0);
    expect(await c.threadMessages.countDocuments()).toBe(0);
  });

  describe('list, patch, delete', () => {
    async function two() {
      mails = [
        { folder: 'INBOX', uid: 1, id: '<old@x>', date: '2026-01-01T00:00:00Z', subject: 'old' },
        { folder: 'INBOX', uid: 2, id: '<new@x>', date: '2026-03-01T00:00:00Z', subject: 'new' },
      ];
      const u = await user('o');
      const b1 = await mailbox(u.headers);
      const b2 = await mailbox(u.headers);
      const newer = (await track(u.headers, b1, '<new@x>')).json();
      const older = (await track(u.headers, b2, '<old@x>')).json();
      const list = async (q = '') => (await call(u.headers, 'GET', `/threads${q}`)).json().items.map((t: { id: string }) => t.id);
      return { u, b1, newer, older, list };
    }

    it('orders by latest activity and filters by mailbox, status, unread and updatedSince', async () => {
      const before = new Date().toISOString();
      const { u, b1, newer, older, list } = await two();
      expect(await list()).toEqual([newer.id, older.id]);
      expect(await list(`?mailboxId=${b1}`)).toEqual([newer.id]);
      expect(await list(`?updatedSince=${before}`)).toEqual([newer.id, older.id]);
      expect(await list(`?updatedSince=${new Date(Date.now() + 60_000).toISOString()}`)).toEqual([]);
      expect(await list('?unreadOnly=true')).toEqual([]);
      await c.threads.updateOne({ _id: new ObjectId(older.id) }, { $set: { unread: true } });
      expect(await list('?unreadOnly=true')).toEqual([older.id]);
      await call(u.headers, 'PATCH', `/threads/${older.id}`, { status: 'paused' });
      expect(await list('?status=paused')).toEqual([older.id]);
      expect(await list('?status=active')).toEqual([newer.id]);
      for (const q of ['?updatedSince=yesterday', '?status=stopped', '?unreadOnly=maybe', '?mailboxId=1']) {
        expect((await call(u.headers, 'GET', `/threads${q}`)).statusCode, q).toBe(400);
      }
    });

    it('patch pauses, resumes and marks read; nothing can be marked unread or renamed', async () => {
      const { u, older } = await two();
      await c.threads.updateOne({ _id: new ObjectId(older.id) }, { $set: { unread: true } });
      const patch = (body: object) => call(u.headers, 'PATCH', `/threads/${older.id}`, body);
      expect((await patch({ unread: false })).json()).toMatchObject({ unread: false, status: 'active' });
      expect((await patch({ status: 'paused' })).json()).toMatchObject({ status: 'paused' });
      expect((await patch({ status: 'active', unread: false })).json()).toMatchObject({ status: 'active' });
      for (const body of [{}, { unread: true }, { status: 'done' }, { subject: 'x' }]) {
        expect((await patch(body)).statusCode, JSON.stringify(body)).toBe(400);
      }
    });

    it('delete removes the thread and its stored messages; it can be tracked again', async () => {
      const { u, b1, newer, list } = await two();
      expect((await call(u.headers, 'DELETE', `/threads/${newer.id}`)).statusCode).toBe(204);
      expect((await call(u.headers, 'DELETE', `/threads/${newer.id}`)).statusCode).toBe(404);
      expect(await c.threadMessages.countDocuments({ threadId: new ObjectId(newer.id) })).toBe(0);
      expect(await list()).toHaveLength(1);
      expect((await track(u.headers, b1, '<new@x>')).statusCode).toBe(201);
    });

    it('removing a mailbox deletes its threads and messages, and only its own', async () => {
      const { u, b1, older, list } = await two();
      expect((await call(u.headers, 'DELETE', `/mailboxes/${b1}`)).statusCode).toBe(204);
      expect(await list()).toEqual([older.id]);
      expect(await c.threadMessages.countDocuments()).toBe(1);
    });
  });

  it('tracking is rate-limited per user', async () => {
    const u = await user('p');
    const other = await user('q');
    const missing = new ObjectId().toHexString();
    let last = 0;
    for (let i = 0; i <= app.config.rateLimit.authMax; i++) last = (await track(u.headers, missing, '<a@x>')).statusCode;
    expect(last).toBe(429);
    expect((await track(other.headers, missing, '<a@x>')).statusCode).toBe(404);
  });
});

describe('IMAP thread session (stand-in client)', () => {
  const eml = (lines: string[]) => Buffer.from([...lines, '', ''].join('\r\n'));

  function client(over: Record<string, unknown> = {}) {
    const queries: Array<{ or?: unknown[] }> = [];
    const locks: Array<{ folder: string; readOnly: boolean }> = [];
    const fake = {
      async list() {
        return [{ path: 'Posta inviata', specialUse: '\\Sent' }];
      },
      async getMailboxLock(folder: string, o: { readOnly: boolean }) {
        locks.push({ folder, readOnly: o.readOnly });
        return { release() {} };
      },
      async search(q: { or?: unknown[] }) {
        queries.push(q);
        return [7, 3];
      },
      async *fetch(_range: string, query: { source?: unknown }) {
        yield query.source
          ? { uid: 3, internalDate: new Date('2026-05-01T00:00:00Z'), source: Buffer.from(`Subject: s\r\nFrom: a@x\r\n\r\n${'y'.repeat(60_000)}`) }
          : {
              uid: 3,
              flags: new Set(['\\Draft']),
              threadId: GM,
              headers: eml(['Message-ID: <m@x>', 'In-Reply-To: <p@x>', 'References: <r@x>', ' <p@x>']),
            };
      },
      ...over,
    };
    return { session: sessionFor(fake as unknown as ImapFlow), queries, locks };
  }

  it('finds folders by SPECIAL-USE', async () => {
    expect(await client().session.folders()).toEqual({ all: null, sent: 'Posta inviata' });
  });

  it('searches the three headers, in batches, read-only, without duplicates', async () => {
    const { session, queries, locks } = client();
    const wanted = Array.from({ length: 12 }, (_, i) => `<${i}@x>`);
    expect(await session.searchByIds('INBOX', wanted)).toEqual([3, 7]);
    expect(queries.map((q) => q.or?.length)).toEqual([30, 6]);
    expect(queries[0]?.or?.slice(0, 3)).toEqual([
      { header: { 'message-id': '<0@x>' } },
      { header: { 'in-reply-to': '<0@x>' } },
      { header: { references: '<0@x>' } },
    ]);
    expect(locks).toEqual([{ folder: 'INBOX', readOnly: true }]);
  });

  it('a search the server refuses is an error, not "no messages"', async () => {
    const { session } = client({ search: async () => false });
    await expect(session.searchByIds('INBOX', ['<a@x>'])).rejects.toMatchObject({ statusCode: 502 });
  });

  it('looks the flagged message up by Message-ID alone', async () => {
    const { session, queries } = client();
    await session.searchByMessageId('INBOX', '<a@x>');
    expect(queries).toEqual([{ header: { 'message-id': '<a@x>' } }]);
  });

  it('parses folded headers, the Gmail thread id and the draft flag', async () => {
    expect(await client().session.headers('INBOX', [3])).toEqual([
      { uid: 3, messageId: '<m@x>', inReplyTo: '<p@x>', references: ['<r@x>', '<p@x>'], gmThreadId: GM, draft: true },
    ]);
  });

  it('parses bodies, takes the server date when the header has none, and caps the text', async () => {
    const [m] = await client().session.contents('INBOX', [3]);
    expect(m).toMatchObject({ uid: 3, subject: 's', from: ['a@x'] });
    expect(m?.date?.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(m?.text).toHaveLength(50_000);
  });
});
