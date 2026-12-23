import type { MailOrganizer } from '../src/services/mail-organizer.js';
import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { collections } from '../src/db/collections.js';
import { AppError } from '../src/lib/errors.js';
import { getProvider } from '../src/providers/index.js';
import { imapMailReader, parseMessage, type MailAccess, type MailReader, type MessageFull, type MessageSummary } from '../src/services/mail-reader.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser } from './helpers.js';

/** Reading mail — SPEC §4. The routes use a fake reader; the parser runs on real RFC 822 text. */

const sum = (uid: number, date: string, seen = false, folder = 'INBOX'): MessageSummary => ({
  folder, uid, messageId: `<m${uid}@x>`, from: ['a@x'], to: ['b@x'], cc: [], subject: `s${uid}`, date, seen, preview: `p${uid}`,
});

describe('messages', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  const calls: Array<{ op: string; address: string; password: string; opts: unknown }> = [];
  let failFor: string | null = null;
  const reader: MailReader = {
    async files(_access, { uid }, only) {
      if (uid === 404) return null;
      const all = [{ index: 0, filename: 'report.pdf', contentType: 'application/pdf', size: 3, data: Buffer.from('PDF') }, { index: 1, filename: 'big.iso', contentType: 'application/x-iso9660-image', size: 99_000_000, data: null }];
      return all.filter((f) => only === undefined || f.index === only);
    },
    async search(a, opts) {
      calls.push({ op: 'search', address: a.address, password: a.password, opts });
      if (a.address === failFor) throw new AppError(502, 'mail_server_unreachable', 'down');
      const day = a.address.startsWith('one') ? '2026-01-02' : '2026-01-01';
      return { items: [sum(3, `${day}T10:00:00.000Z`)], total: 5, truncated: a.address.startsWith('two') };
    },
    async folders() {
      return [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' }];
    },
    async getMany(a, refs) {
      calls.push({ op: 'getMany', address: a.address, password: a.password, opts: refs });
      if (a.address === failFor) throw new AppError(422, 'mailbox_login_failed', 'refused');
      return Promise.all(refs.map(async (r) => (await reader.get(a, { ...r, markSeen: false })) ?? ('not_found' as const)));
    },
    async list(a: MailAccess, opts) {
      calls.push({ op: 'list', address: a.address, password: a.password, opts });
      if (a.address === failFor) throw new AppError(502, 'mail_server_unreachable', 'down');
      const base = a.address.startsWith('one') ? '2026-01-02' : '2026-01-01';
      return [sum(2, `${base}T10:00:00.000Z`), sum(1, `${base}T09:00:00.000Z`, true)].slice(0, opts.limit);
    },
    async findByMessageId() {
      return null;
    },
    async get(a, opts): Promise<MessageFull | null> {
      calls.push({ op: 'get', address: a.address, password: a.password, opts });
      if (opts.uid === 404) return null;
      return { ...sum(opts.uid, '2026-01-01T00:00:00.000Z', opts.markSeen, opts.folder), replyTo: [], inReplyTo: null, references: [], text: 'hi', attachments: [] };
    },
  };

  const organized: unknown[] = [];
  const organizer: MailOrganizer = {
    async apply(a, refs, action) {
      organized.push({ address: a.address, refs, action });
      return refs.map((r) => (r.uid === 404 ? ('not_found' as const) : { folder: 'Trash', uid: r.uid + 1 }));
    },
  };

  beforeAll(async () => {
    app = await buildTestApp({}, { mailReader: reader, mailOrganizer: organizer, mailVerifier: async () => {} });
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    calls.length = 0;
    failFor = null;
    await Promise.all([c.users.deleteMany({}), c.apiTokens.deleteMany({}), c.mailboxes.deleteMany({})]);
  });

  async function user(name: string, scopes: Parameters<typeof seedApiToken>[2] = ['mail:read']) {
    const userId = await seedUser(app, name);
    return { userId, headers: bearer((await seedApiToken(app, userId, scopes)).token) };
  }
  const get = (headers: Record<string, string>, url: string) => app.inject({ method: 'GET', url, headers });
  async function registered(headers: Record<string, string>, provider: 'gmail' | 'aruba', address: string, appPassword: string) {
    const r = await app.inject({ method: 'POST', url: '/mailboxes', headers, payload: { provider, address, appPassword } });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }
  const full = ['mail:read', 'mailboxes:write'] as const;

  it('needs mail:read, and the scope is the only one needed', async () => {
    const t = await user('noread', ['drafts:write']);
    expect((await get(t.headers, '/messages')).statusCode).toBe(403);
    expect((await get(t.headers, `/mailboxes/${new ObjectId().toHexString()}/messages`)).statusCode).toBe(403);
  });

  it('lists one mailbox, with the stored password decrypted for the reader and never in the response', async () => {
    const t = await user('alice', [...full]);
    const id = await registered(t.headers, 'aruba', 'one@aruba.it', 'pa ss 1');
    const res = await get(t.headers, `/mailboxes/${id}/messages?limit=1&unread=true&folder=Archive`);
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([{ mailboxId: id, ...sum(2, '2026-01-02T10:00:00.000Z') }]);
    expect(calls[0]).toMatchObject({ op: 'list', address: 'one@aruba.it', password: 'pa ss 1', opts: { folder: 'Archive', limit: 1, unread: true } });
    expect(res.body).not.toContain('pa ss 1');
  });

  it('defaults: INBOX, limit 20, unread false; bad query → 400', async () => {
    const t = await user('bob', [...full]);
    const id = await registered(t.headers, 'gmail', 'bob@gmail.com', 'abcd efgh ijkl mnop');
    await get(t.headers, `/mailboxes/${id}/messages`);
    expect(calls[0]?.opts).toEqual({ folder: 'INBOX', limit: 20, unread: false });
    expect(calls[0]?.password).toBe('abcdefghijklmnop'); // Gmail spaces are stripped when stored
    for (const q of ['limit=0', 'limit=101', 'limit=x', 'unread=maybe', 'folder=']) {
      expect((await get(t.headers, `/mailboxes/${id}/messages?${q}`)).statusCode).toBe(400);
    }
  });

  it('another user’s mailbox and an unknown one are 404 on every route, and the reader is never called', async () => {
    const alice = await user('alice2', [...full]);
    const mallory = await user('mallory');
    const id = await registered(alice.headers, 'gmail', 'a@gmail.com', 'abcdabcdabcdabcd');
    calls.length = 0;
    for (const url of [`/mailboxes/${id}/messages`, `/mailboxes/${id}/messages/latest`, `/mailboxes/${id}/messages/5`, `/mailboxes/${new ObjectId().toHexString()}/messages`]) {
      const res = await get(mallory.headers, url);
      expect(res.statusCode, url).toBe(404);
    }
    expect(calls).toHaveLength(0);
  });

  it('one message: markSeen defaults to false and is passed on; unknown uid → 404; bad uid → 400', async () => {
    const t = await user('carol', [...full]);
    const id = await registered(t.headers, 'gmail', 'c@gmail.com', 'abcdabcdabcdabcd');
    const a = await get(t.headers, `/mailboxes/${id}/messages/7`);
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ mailboxId: id, uid: 7, text: 'hi', seen: false });
    expect(calls.at(-1)?.opts).toEqual({ uid: 7, folder: 'INBOX', markSeen: false });
    expect((await get(t.headers, `/mailboxes/${id}/messages/7?markSeen=true`)).json().seen).toBe(true);
    expect((await get(t.headers, `/mailboxes/${id}/messages/404`)).statusCode).toBe(404);
    expect((await get(t.headers, `/mailboxes/${id}/messages/0`)).statusCode).toBe(400);
    expect((await get(t.headers, `/mailboxes/${id}/messages/abc`)).statusCode).toBe(400);
  });

  it('latest: the newest INBOX message in full, without marking it seen', async () => {
    const t = await user('dave', [...full]);
    const id = await registered(t.headers, 'gmail', 'd@gmail.com', 'abcdabcdabcdabcd');
    const res = await get(t.headers, `/mailboxes/${id}/messages/latest`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ uid: 2, text: 'hi' });
    expect(calls.at(-1)?.opts).toMatchObject({ uid: 2, markSeen: false });
  });

  const post = (headers: Record<string, string>, url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });

  it('search: one mailbox, or all of them with totals added and failures listed', async () => {
    const t = await user('sara', [...full]);
    const m1 = await registered(t.headers, 'gmail', 'one@gmail.com', 'abcdabcdabcdabcd');
    const m2 = await registered(t.headers, 'aruba', 'two@aruba.it', 'x');
    const m3 = await registered(t.headers, 'aruba', 'bad@aruba.it', 'x');
    failFor = 'bad@aruba.it';

    const all = await post(t.headers, '/messages/search', { query: 'invoice', unread: true, before: '2026-03-01' });
    expect(all.statusCode).toBe(200);
    expect(all.json()).toMatchObject({ total: 10, truncated: true, errors: [{ mailboxId: m3, error: 'mail_server_unreachable' }] });
    expect(all.json().items.map((i: { mailboxId: string; preview: string }) => [i.mailboxId, i.preview])).toEqual([[m1, 'p3'], [m2, 'p3']]);
    expect(calls.find((c) => c.op === 'search')?.opts).toEqual({ folder: undefined, limit: 20, criteria: { words: ['invoice'], unread: true, before: new Date('2026-03-01') } });

    const one = await post(t.headers, '/messages/search', { mailboxId: m2, folder: 'Archive', limit: 1 });
    expect(one.json()).toMatchObject({ total: 5, errors: [] });
    expect(calls.at(-1)?.opts).toMatchObject({ folder: 'Archive', limit: 1 });
    expect((await post(t.headers, '/messages/search', { mailboxId: m3 })).statusCode).toBe(502);
  });

  it('search refuses control characters, a folder without a mailbox, bad dates and unknown fields', async () => {
    const t = await user('sam', [...full]);
    for (const body of [{ query: 'a\r\nb' }, { from: 'a\u0000' }, { folder: 'INBOX' }, { since: '01/01/2026' }, { query: 'a b c d e f g h i j k' }, { limit: 0 }, { text: 'x' }]) {
      expect((await post(t.headers, '/messages/search', body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it('batch: in the order asked, one read per mailbox, with what failed listed', async () => {
    const t = await user('bea', [...full]);
    const m1 = await registered(t.headers, 'gmail', 'bea@gmail.com', 'abcdabcdabcdabcd');
    const m2 = await registered(t.headers, 'aruba', 'bea@aruba.it', 'x');
    const gone = new ObjectId().toHexString();
    const ref = (mailboxId: string, uid: number) => ({ mailboxId, folder: 'INBOX', uid });
    failFor = 'bea@aruba.it';
    calls.length = 0;

    const res = await post(t.headers, '/messages/batch', { messages: [ref(m1, 8), ref(m2, 1), ref(m1, 404), ref(gone, 1), ref(m1, 7)] });
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((i: { uid: number }) => i.uid)).toEqual([8, 7]);
    expect(res.json().errors).toEqual([
      { ...ref(m2, 1), error: 'mailbox_login_failed' },
      { ...ref(m1, 404), error: 'not_found' },
      { ...ref(gone, 1), error: 'not_found' },
    ]);
    expect(calls.filter((c) => c.op === 'getMany')).toHaveLength(2);
    for (const bad of [{ messages: [] }, { messages: [{ mailboxId: m1, uid: 1 }] }, { messages: Array.from({ length: 21 }, () => ref(m1, 1)) }]) {
      expect((await post(t.headers, '/messages/batch', bad)).statusCode).toBe(400);
    }
  });

  it('the new routes hide other users’ mailboxes and need mail:read', async () => {
    const alice = await user('alice3', [...full]);
    const mallory = await user('mallory3');
    const noread = await user('noread3', ['drafts:write']);
    const id = await registered(alice.headers, 'gmail', 'a3@gmail.com', 'abcdabcdabcdabcd');
    calls.length = 0;

    expect((await get(mallory.headers, `/mailboxes/${id}/folders`)).statusCode).toBe(404);
    expect((await post(mallory.headers, '/messages/search', { mailboxId: id })).statusCode).toBe(404);
    expect((await post(mallory.headers, '/messages/batch', { messages: [{ mailboxId: id, folder: 'INBOX', uid: 1 }] })).json()).toMatchObject({ items: [], errors: [{ error: 'not_found' }] });
    expect((await get(mallory.headers, `/mailboxes/${id}/messages/1/conversation`)).statusCode).toBe(404);
    expect(calls).toHaveLength(0);

    expect((await get(noread.headers, `/mailboxes/${id}/folders`)).statusCode).toBe(403);
    expect((await post(noread.headers, '/messages/search', {})).statusCode).toBe(403);
    expect((await post(noread.headers, '/messages/batch', {})).statusCode).toBe(403);
    expect((await get(noread.headers, `/mailboxes/${id}/messages/1/conversation`)).statusCode).toBe(403);
    expect((await get(alice.headers, `/mailboxes/${id}/folders`)).json()).toEqual({ items: [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' }] });
  });

  it('search and batch share a per-user limit that listing does not count against', async () => {
    const limited = await buildTestApp({ rateLimit: { authMax: 1000, adminMax: 1000, mailMax: 2, window: '1 minute' } }, { mailReader: reader, mailVerifier: async () => {} });
    try {
      const headersFor = async (name: string) => bearer((await seedApiToken(limited, await seedUser(limited, name), ['mail:read'])).token);
      const ann = await headersFor('ann');
      const search = (headers: Record<string, string>) => limited.inject({ method: 'POST', url: '/messages/search', headers, payload: {} });
      expect((await search(ann)).statusCode).toBe(200);
      expect((await search(ann)).statusCode).toBe(200);
      const refused = await search(ann);
      expect(refused.statusCode).toBe(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect((await limited.inject({ method: 'GET', url: '/messages', headers: ann })).statusCode).toBe(200);
      expect((await search(await headersFor('ben'))).statusCode).toBe(200);
    } finally {
      await closeTestApp(limited);
    }
  });

  it('organize: needs mail:organize, passes the action on and reports each message', async () => {
    organized.length = 0;
    const t = await user('org', ['mail:read', 'mailboxes:write', 'mail:organize']);
    const id = await registered(t.headers, 'aruba', 'org@aruba.it', 'x');
    const messages = [{ mailboxId: id, folder: 'INBOX', uid: 3 }, { mailboxId: id, folder: 'INBOX', uid: 404 }];
    const res = await post(t.headers, '/messages/organize', { action: 'move', to: 'Old', messages });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [{ mailboxId: id, folder: 'INBOX', uid: 3, newFolder: 'Trash', newUid: 4 }],
      errors: [{ mailboxId: id, folder: 'INBOX', uid: 404, error: 'not_found' }],
    });
    expect(organized).toEqual([{ address: 'org@aruba.it', refs: [{ folder: 'INBOX', uid: 3 }, { folder: 'INBOX', uid: 404 }], action: { type: 'move', to: 'Old' } }]);
    const reader = await user('orgread', ['mail:read', 'drafts:write']);
    expect((await post(reader.headers, '/messages/organize', { action: 'trash', messages })).json()).toMatchObject({ scope: 'mail:organize' });
    for (const bad of [{ action: 'delete', messages }, { action: 'move', messages }, { action: 'trash', to: 'x', messages }, { action: 'trash', messages: [] }]) {
      expect((await post(t.headers, '/messages/organize', bad)).statusCode, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
  });

  it('organize never touches a mailbox of another user, and does nothing if one of them is not theirs', async () => {
    organized.length = 0;
    const a = await user('own', ['mailboxes:write', 'mail:organize']);
    const b = await user('intruder', ['mailboxes:write', 'mail:organize']);
    const mine = await registered(a.headers, 'aruba', 'own@aruba.it', 'x');
    const theirs = await registered(b.headers, 'aruba', 'intruder@aruba.it', 'x');
    const res = await post(b.headers, '/messages/organize', {
      action: 'trash',
      messages: [{ mailboxId: theirs, folder: 'INBOX', uid: 1 }, { mailboxId: mine, folder: 'INBOX', uid: 1 }],
    });
    expect(res.statusCode).toBe(404);
    expect(organized).toEqual([]);
  });

  it('one attachment downloads as a file; unknown is 404, too large 413, someone else’s 404', async () => {
    const t = await user('dl', [...full]);
    const id = await registered(t.headers, 'aruba', 'dl@aruba.it', 'x');
    const res = await get(t.headers, `/mailboxes/${id}/messages/5/attachments/0`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('PDF');
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain('attachment; filename="report.pdf"');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect((await get(t.headers, `/mailboxes/${id}/messages/5/attachments/1`)).statusCode).toBe(413);
    expect((await get(t.headers, `/mailboxes/${id}/messages/5/attachments/2`)).statusCode).toBe(404);
    expect((await get(t.headers, `/mailboxes/${id}/messages/404/attachments/0`)).statusCode).toBe(404);
    const other = await user('dl2', [...full]);
    expect((await get(other.headers, `/mailboxes/${id}/messages/5/attachments/0`)).statusCode).toBe(404);
  });

  it('GET /messages merges every mailbox newest first, and one failing mailbox only lands in errors', async () => {
    const t = await user('erin', [...full]);
    const m1 = await registered(t.headers, 'gmail', 'one@gmail.com', 'abcdabcdabcdabcd');
    const m2 = await registered(t.headers, 'aruba', 'two@aruba.it', 'x');
    const m3 = await registered(t.headers, 'aruba', 'bad@aruba.it', 'x');
    failFor = 'bad@aruba.it';
    const res = await get(t.headers, '/messages?limit=3');
    expect(res.statusCode).toBe(200);
    const { items, errors } = res.json();
    expect(items.map((i: { mailboxId: string; uid: number }) => [i.mailboxId, i.uid])).toEqual([[m1, 2], [m1, 1], [m2, 2]]);
    expect(errors).toEqual([{ mailboxId: m3, error: 'mail_server_unreachable' }]);
    const other = await user('frank');
    expect((await get(other.headers, '/messages')).json()).toEqual({ items: [], errors: [] });
  });
});

describe('parseMessage (real mailparser)', () => {
  const base = { folder: 'INBOX', uid: 9, seen: false };
  const eml = (lines: string[]) => Buffer.from(lines.join('\r\n'));

  it('plain text, threading headers and attachment list', async () => {
    const m = await parseMessage(eml([
      'From: Ann <ann@x.test>', 'To: bob@x.test, Cy <cy@x.test>', 'Subject: Hello', 'Date: Thu, 01 Jan 2026 10:00:00 +0000',
      'Message-ID: <m1@x.test>', 'In-Reply-To: <m0@x.test>', 'References: <a@x.test> <m0@x.test>',
      'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=b', '',
      '--b', 'Content-Type: text/plain; charset=utf-8', '', 'Body text', '--b',
      'Content-Type: application/pdf; name="a.pdf"', 'Content-Disposition: attachment; filename="a.pdf"', 'Content-Transfer-Encoding: base64', '', 'SGVsbG8=', '--b--', '',
    ]), base);
    expect(m).toMatchObject({
      uid: 9, messageId: '<m1@x.test>', from: ['Ann <ann@x.test>'], to: ['bob@x.test', 'Cy <cy@x.test>'], subject: 'Hello',
      date: '2026-01-01T10:00:00.000Z', inReplyTo: '<m0@x.test>', references: ['<a@x.test>', '<m0@x.test>'],
      attachments: [{ filename: 'a.pdf', contentType: 'application/pdf', size: 5 }],
    });
    expect(m.text.trim()).toBe('Body text');
  });

  it('HTML-only mail becomes plain text with no markup or script', async () => {
    const m = await parseMessage(eml([
      'From: a@x.test', 'Subject: h', 'Content-Type: text/html; charset=utf-8', '', '<p>Hi <b>there</b></p><script>alert(1)</script>',
    ]), base);
    expect(m.text).toContain('Hi there');
    expect(m.text).not.toContain('<');
    expect(m.text).not.toContain('alert');
  });

  it('missing headers give empty values, not crashes', async () => {
    const m = await parseMessage(eml(['Subject: x', '', 'y']), base);
    expect(m).toMatchObject({ messageId: null, from: [], to: [], cc: [], inReplyTo: null, references: [], date: null });
  });
});

describe('imapMailReader errors', () => {
  it('an unreachable server is a fixed 502, not the raw error', async () => {
    const srv = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    await new Promise((r) => srv.close(r));
    const provider = { ...getProvider('gmail'), imap: { host: '127.0.0.1', port, secure: false } };
    const err = await imapMailReader.list({ provider, address: 'a@x.test', password: 'pw-secret' }, { folder: 'INBOX', limit: 1, unread: false }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ statusCode: 502, code: 'mail_server_unreachable' });
    expect(JSON.stringify(err)).not.toContain('pw-secret');
  });
});
