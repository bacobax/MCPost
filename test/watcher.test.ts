import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ImapFlow } from 'imapflow';
import { ObjectId } from 'mongodb';
import { collections } from '../src/db/collections.js';
import { AppError } from '../src/lib/errors.js';
import type { ThreadMessageAdded } from '../src/lib/events.js';
import { MAX_STORED_MESSAGES } from '../src/repositories/threads.js';
import type { ThreadSession, ThreadSource } from '../src/services/thread-source.js';
import { watchSessionFor, type WatchSession, type WatchSource } from '../src/services/watch-source.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser, testConfig } from './helpers.js';

/** The watcher — SPEC §6.4. The IMAP connections are faked: no socket is opened. */

interface Mail {
  folder: string;
  uid: number;
  id: string;
  irt?: string;
  refs?: string[];
  gm?: string;
  draft?: boolean;
  from?: string;
  subject?: string;
  date?: string;
  arrived: Date;
}

const SENT = 'INBOX.Sent';
const ALL = '[Gmail]/All Mail';

/** A mail server in memory, shared by the backfill and the watcher fakes. */
function server() {
  const s = {
    mails: [] as Mail[],
    all: null as string | null,
    uidValidity: '1',
    nextUid: 1,
    /** Bumped on every delivery; a waiting watcher wakes. */
    version: 0,
    listeners: new Set<() => void>(),
    /** Connections blocked in waitForNew, with the version they had seen. */
    waiting: new Map<object, number>(),
    connects: 0,
    open: 0,
    dropNext: false,
    read: [] as string[],
    idleFolders: [] as string[],
    /** Runs once while the backfill downloads bodies. */
    during: null as (() => Promise<unknown>) | null,
    deliver(mail: Omit<Mail, 'uid' | 'folder' | 'arrived'> & { folder?: string }) {
      const added = { folder: 'INBOX', ...mail, uid: s.nextUid++, arrived: new Date() };
      s.mails.push(added);
      s.announce();
      return added;
    },
    announce() {
      s.version++;
      for (const wake of [...s.listeners]) wake();
    },
    reset() {
      Object.assign(s, { mails: [], all: null, uidValidity: '1', nextUid: 1, connects: 0, open: 0, dropNext: false, read: [], idleFolders: [], during: null });
    },
  };

  const session: ThreadSession = {
    async folders() {
      return { all: s.all, sent: SENT };
    },
    async state() {
      return { uidValidity: s.uidValidity, uidNext: s.nextUid };
    },
    async searchByMessageId(folder, id) {
      return s.mails.filter((m) => m.folder === folder && m.id.includes(id)).map((m) => m.uid);
    },
    async searchByIds(folder, ids) {
      return s.mails
        .filter((m) => m.folder === folder && ids.some((id) => [m.id, m.irt, ...(m.refs ?? [])].some((v) => v?.includes(id))))
        .map((m) => m.uid);
    },
    async searchByGmThread(folder, gm) {
      return s.mails.filter((m) => m.folder === folder && m.gm === gm).map((m) => m.uid);
    },
    async headers(folder, uids) {
      return s.mails
        .filter((m) => m.folder === folder && uids.includes(m.uid))
        .map((m) => ({ uid: m.uid, messageId: m.id, inReplyTo: m.irt ?? null, references: m.refs ?? [], gmThreadId: m.gm ?? null, draft: m.draft ?? false }));
    },
    async contents(folder, uids) {
      return s.mails
        .filter((m) => m.folder === folder && uids.includes(m.uid))
        .map((m) => ({
          uid: m.uid,
          from: [m.from ?? 'Ann <ann@x.test>'],
          to: ['bob@x.test'],
          cc: [],
          date: new Date(m.date ?? '2026-01-01T00:00:00Z'),
          subject: m.subject ?? 'Plans',
          text: `text of ${m.id}`,
        }));
    },
  };

  const threadSource: ThreadSource = {
    async open(_access, fn) {
      return fn({
        ...session,
        async contents(folder, uids) {
          const hook = s.during;
          s.during = null;
          await hook?.();
          return session.contents(folder, uids);
        },
      });
    },
  };

  const watchSource: WatchSource = {
    async connect() {
      s.connects++;
      s.open++;
      // Taken on connect: mail delivered during the first scan must still wake the first wait.
      let seen = s.version;
      const connection: WatchSession = {
        ...session,
        async uidsAfter(folder, uid) {
          if (s.dropNext) {
            s.dropNext = false;
            throw new AppError(502, 'mail_server_unreachable', 'dropped', { protocol: 'imap' });
          }
          s.read.push(folder);
          return s.mails.filter((m) => m.folder === folder && m.uid > uid).map((m) => m.uid);
        },
        async uidsSince(folder, since) {
          // By arrival, like IMAP SINCE.
          return s.mails.filter((m) => m.folder === folder && m.arrived >= since).map((m) => m.uid);
        },
        async waitForNew(folder, _ms, signal) {
          s.idleFolders.push(folder);
          if (s.version === seen && !signal.aborted) {
            s.waiting.set(connection, s.version);
            await new Promise<void>((resolve) => {
              const done = () => {
                s.listeners.delete(done);
                signal.removeEventListener('abort', done);
                s.waiting.delete(connection);
                resolve();
              };
              s.listeners.add(done);
              signal.addEventListener('abort', done);
            });
          }
          seen = s.version;
        },
        async close() {
          s.open--;
          s.waiting.delete(connection);
        },
      };
      return connection;
    },
  };
  return { s, threadSource, watchSource };
}

/** The worker runs on its own: wait for it, generously, since a loaded machine is slow. */
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 10 });

describe('watcher', () => {
  const { s, threadSource, watchSource } = server();
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  const events: ThreadMessageAdded[] = [];

  beforeAll(async () => {
    app = await buildTestApp(
      { watcher: { ...testConfig().watcher, enabled: true } },
      { threadSource, watchSource, mailVerifier: async () => {} },
    );
    await app.ready();
    c = collections(app.mongo.db);
    app.events.on('thread.message_added', (e) => events.push(e));
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    await app.watcher.stop();
    s.reset();
    events.length = 0;
    await Promise.all([c.users, c.apiTokens, c.mailboxes, c.threads, c.threadMessages, c.watchState].map((col) => col.deleteMany({})));
    await app.watcher.start();
  });

  /** Waits until every connection is idle and has seen everything delivered so far. */
  const settled = (connections = 1) =>
    eventually(() => {
      expect([...s.waiting.values()]).toEqual(Array(connections).fill(s.version));
    });

  async function user(name: string) {
    const userId = await seedUser(app, name);
    const { token } = await seedApiToken(app, userId, ['mail:read', 'threads:read', 'threads:write', 'mailboxes:write']);
    return { userId, headers: bearer(token) };
  }
  async function mailbox(h: Record<string, string>, provider: 'gmail' | 'aruba' = 'aruba') {
    const address = `${new ObjectId().toHexString().slice(-10)}@${provider === 'gmail' ? 'gmail.com' : 'aruba.it'}`;
    const r = await app.inject({ method: 'POST', url: '/mailboxes', headers: h, payload: { provider, address, appPassword: 'pw' } });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }
  const call = (h: Record<string, string>, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: h, ...(payload ? { payload } : {}) });
  async function track(h: Record<string, string>, mailboxId: string, messageId: string) {
    const r = await call(h, 'POST', '/threads', { mailboxId, messageId });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }
  const get = async (h: Record<string, string>, id: string) => (await call(h, 'GET', `/threads/${id}`)).json();
  const ids = async (h: Record<string, string>, id: string) => (await get(h, id)).messages.map((m: { messageId: string }) => m.messageId);
  const watching = async (h: Record<string, string>) => (await call(h, 'GET', '/mailboxes')).json().items[0].watching as boolean;

  /** A user with one tracked thread <root@x>, the watcher idle. */
  async function setup(name = 'ann', provider: 'gmail' | 'aruba' = 'aruba') {
    const u = await user(name);
    const box = await mailbox(u.headers, provider);
    s.deliver({ id: '<root@x>', ...(provider === 'gmail' ? { folder: ALL, gm: '77' } : {}) });
    const thread = await track(u.headers, box, '<root@x>');
    await settled();
    return { ...u, box, thread };
  }
  const reply = (id: string, more: Partial<Mail> = {}) => s.deliver({ id, irt: '<root@x>', date: '2026-02-01T00:00:00Z', ...more });

  it('adds a new reply, marks the thread unread and emits one event; nothing else matches', async () => {
    const t = await setup();
    expect(await watching(t.headers)).toBe(true);
    const before = new Date().toISOString();
    s.deliver({ id: '<other@x>', subject: 'Plans' });
    reply('<draft@x>', { draft: true });
    reply('<r1@x>', { from: 'Cy <cy@x.test>' });
    await settled();

    const thread = await get(t.headers, t.thread);
    expect(thread).toMatchObject({ unread: true, messageCount: 2, lastActivityAt: '2026-02-01T00:00:00.000Z' });
    expect(thread.participants).toContain('Cy <cy@x.test>');
    expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<r1@x>']);
    expect((await call(t.headers, 'GET', `/threads?updatedSince=${before}`)).json().items).toHaveLength(1);
    expect(events).toEqual([expect.objectContaining({ threadId: t.thread, mailboxId: t.box, from: ['Cy <cy@x.test>'], snippet: 'text of <r1@x>' })]);
    expect(s.idleFolders.at(-1)).toBe('INBOX');
  });

  it('stops the watcher when the admin deletes the user (SPEC §1.2)', async () => {
    const t = await setup();
    expect(s.open).toBeGreaterThan(0);
    const res = await app.inject({ method: 'DELETE', url: `/admin/users/${t.userId.toHexString()}`, headers: bearer(testConfig().adminToken) });
    expect(res.statusCode).toBe(204);
    await eventually(() => expect(s.open).toBe(0));
    expect(app.watcher.isWatching(t.box)).toBe(false);
  });

  it('reads Sent before INBOX, so a reply to a sent message is matched in the same pass', async () => {
    const t = await setup();
    s.mails.push({ folder: SENT, uid: s.nextUid++, id: '<mine@x>', irt: '<root@x>', arrived: new Date() });
    s.deliver({ id: '<answer@x>', irt: '<mine@x>' });
    await settled();
    expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<mine@x>', '<answer@x>']);
  });

  it('on Gmail watches only All Mail, and follows the Gmail thread id', async () => {
    s.all = ALL;
    const t = await setup('gem', 'gmail');
    s.read.length = 0;
    s.deliver({ id: '<new-subject@x>', folder: ALL, gm: '77' });
    await settled();
    expect(await ids(t.headers, t.thread)).toContain('<new-subject@x>');
    expect(new Set(s.read)).toEqual(new Set([ALL]));
    expect(s.connects).toBe(1);
  });

  it('a reply that arrives while its conversation is being tracked is not missed', async () => {
    const t = await setup();
    s.deliver({ id: '<second@x>' });
    await settled();
    // The other thread keeps the watcher running: it reads the reply before the new thread is stored.
    s.during = async () => {
      s.deliver({ id: '<late@x>', irt: '<second@x>' });
      await settled();
    };
    const second = await track(t.headers, t.box, '<second@x>');
    await eventually(async () => expect(await ids(t.headers, second)).toEqual(['<second@x>', '<late@x>']));
  });

  it('picks up what arrived while the server was off, and reading twice changes nothing', async () => {
    const t = await setup();
    await app.watcher.stop();
    expect(s.open).toBe(0);
    reply('<away@x>');
    await app.watcher.start();
    await settled();
    expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<away@x>']);

    await call(t.headers, 'PATCH', `/threads/${t.thread}`, { unread: false });
    await app.watcher.stop();
    await c.watchState.updateMany({}, { $set: { lastUid: 0 } });
    await app.watcher.start();
    await settled();
    expect(await get(t.headers, t.thread)).toMatchObject({ unread: false, messageCount: 2 });
    expect(events).toHaveLength(1);
  });

  it('reads again after UIDVALIDITY changes, without repeating messages', async () => {
    const t = await setup();
    reply('<r1@x>');
    await settled();
    s.uidValidity = '2';
    reply('<r2@x>');
    await settled();
    expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<r1@x>', '<r2@x>']);
    expect(events).toHaveLength(2);
    expect(await c.watchState.countDocuments({ uidValidity: '2' })).toBe(2);
  });

  it('reconnects after a lost connection and misses nothing', async () => {
    const t = await setup();
    s.dropNext = true;
    reply('<r1@x>');
    await eventually(async () => expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<r1@x>']));
    await settled();
    expect(s.connects).toBe(2);
    expect(events).toHaveLength(1);
    expect(s.open).toBe(1);
  });

  it('a paused thread gets nothing until it is resumed, with or without another active thread', async () => {
    const t = await setup();
    s.deliver({ id: '<second@x>' });
    const second = await track(t.headers, t.box, '<second@x>');
    await settled();

    await call(t.headers, 'PATCH', `/threads/${t.thread}`, { status: 'paused' });
    reply('<while-paused@x>');
    await settled();
    expect(await ids(t.headers, t.thread)).toEqual(['<root@x>']);
    await call(t.headers, 'PATCH', `/threads/${t.thread}`, { status: 'active' });
    await eventually(async () => expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<while-paused@x>']));

    for (const id of [t.thread, second]) await call(t.headers, 'PATCH', `/threads/${id}`, { status: 'paused' });
    expect(s.open).toBe(0);
    expect(await watching(t.headers)).toBe(false);
    reply('<all-paused@x>');
    await call(t.headers, 'PATCH', `/threads/${t.thread}`, { status: 'active' });
    await eventually(async () => expect(await ids(t.headers, t.thread)).toContain('<all-paused@x>'));
  });

  it('resuming after the folder was rebuilt still finds what arrived during the pause', async () => {
    const t = await setup();
    s.deliver({ id: '<second@x>' });
    await track(t.headers, t.box, '<second@x>');
    await settled();
    await call(t.headers, 'PATCH', `/threads/${t.thread}`, { status: 'paused' });
    reply('<while-paused@x>');
    await settled();
    s.uidValidity = '2';
    s.announce();
    await settled();
    await call(t.headers, 'PATCH', `/threads/${t.thread}`, { status: 'active' });
    await eventually(async () => expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<while-paused@x>']));
  });

  it('finishes a write that was interrupted after storing the message', async () => {
    const t = await setup();
    await app.watcher.stop();
    const late = reply('<r1@x>');
    const root = (await c.threadMessages.findOne({ messageId: '<root@x>' }))!;
    await c.threadMessages.insertOne({ ...root, _id: new ObjectId(), messageId: late.id, inReplyTo: '<root@x>', uid: late.uid });
    await app.watcher.start();
    await settled();
    expect(await get(t.headers, t.thread)).toMatchObject({ messageCount: 2, unread: true });
    expect(await c.threadMessages.countDocuments()).toBe(2);
    expect(events).toHaveLength(1);
  });

  it('a message linking two tracked threads goes to one of them, and reading carries on', async () => {
    const t = await setup();
    s.deliver({ id: '<second@x>' });
    const second = await track(t.headers, t.box, '<second@x>');
    await settled();
    s.deliver({ id: '<both@x>', irt: '<second@x>', refs: ['<root@x>', '<second@x>'] });
    s.deliver({ id: '<next@x>', irt: '<root@x>' });
    await settled();
    expect(await ids(t.headers, second)).toEqual(['<second@x>', '<both@x>']);
    expect(await ids(t.headers, t.thread)).toEqual(['<root@x>', '<next@x>']);
    expect(s.connects).toBe(1);
  });

  it('stops when the last thread is untracked', async () => {
    const t = await setup();
    await call(t.headers, 'DELETE', `/threads/${t.thread}`);
    expect(s.open).toBe(0);
    expect(await watching(t.headers)).toBe(false);
  });

  it('stops when the mailbox is removed, and leaves no cursor behind', async () => {
    const t = await setup();
    await call(t.headers, 'DELETE', `/mailboxes/${t.box}`);
    expect(s.open).toBe(0);
    expect(await c.watchState.countDocuments()).toBe(0);
    expect(await c.threadMessages.countDocuments()).toBe(0);
  });

  it('a disabled user is not watched; enabling them starts it again', async () => {
    const t = await setup();
    const admin = bearer(app.config.adminToken);
    const set = (disabled: boolean) => call(admin, 'PATCH', `/admin/users/${t.userId.toHexString()}`, { disabled });

    expect((await set(true)).statusCode).toBe(200);
    expect(s.open).toBe(0);
    await app.watcher.stop();
    await app.watcher.start();
    expect(s.open).toBe(0);

    reply('<r1@x>');
    await set(false);
    await settled();
    expect(await c.threads.findOne({})).toMatchObject({ messageCount: 2 });
  });

  it("never adds one user's mail to another user's thread", async () => {
    const a = await setup('ann');
    const b = await user('ben');
    const boxB = await mailbox(b.headers);
    const threadB = await track(b.headers, boxB, '<root@x>');
    await settled(2);
    await call(a.headers, 'PATCH', `/threads/${a.thread}`, { status: 'paused' });
    reply('<r1@x>');
    await settled();
    expect(await ids(b.headers, threadB)).toEqual(['<root@x>', '<r1@x>']);
    expect(await c.threadMessages.countDocuments({ userId: a.userId })).toBe(1);
  });

  it(`keeps the newest ${MAX_STORED_MESSAGES} messages of a long conversation`, async () => {
    const t = await setup();
    for (let i = 0; i < MAX_STORED_MESSAGES; i++) reply(`<n${i}@x>`, { date: new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString() });
    await eventually(async () => expect(await c.threadMessages.countDocuments({ messageId: `<n${MAX_STORED_MESSAGES - 1}@x>` })).toBe(1));
    await settled();
    const kept = await ids(t.headers, t.thread);
    expect(kept).toHaveLength(MAX_STORED_MESSAGES);
    expect(kept).not.toContain('<root@x>');
    expect((await get(t.headers, t.thread)).messageCount).toBe(MAX_STORED_MESSAGES);
  });
});

describe('watch connection', () => {
  function standIn() {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(client, {
      mailbox: { path: 'INBOX' },
      getMailboxLock: async (path: string) => {
        client.mailbox = { path };
        return { release() {} };
      },
      // What a server answers to `n:*` when nothing is above n: the last message.
      search: async () => [7],
      mailboxOpen: vi.fn(async (path: string) => {
        client.mailbox = { path };
      }),
      logout: async () => {},
      idle: vi.fn(async () => {}),
    });
    return { client, session: watchSessionFor(client as unknown as ImapFlow) };
  }
  const arrive = (client: EventEmitter, path = 'INBOX') => client.emit('exists', { path, count: 2, prevCount: 1 });
  const never = new AbortController().signal;

  it('does not report the last message as new', async () => {
    const { session } = standIn();
    expect(await session.uidsAfter('INBOX', 7)).toEqual([]);
    expect(await session.uidsAfter('INBOX', 6)).toEqual([7]);
  });

  it('wakes on new mail, also mail announced before the wait', async () => {
    const { client, session } = standIn();
    arrive(client);
    await session.waitForNew('INBOX', 60_000, never);

    const waiting = session.waitForNew('INBOX', 60_000, never);
    setImmediate(() => arrive(client));
    await waiting;
    expect(client.mailboxOpen).not.toHaveBeenCalled();
    expect(client.idle).toHaveBeenCalledWith({ whenFree: true });
  });

  it('selects the watched folder again if another was read last', async () => {
    const { client, session } = standIn();
    await session.uidsAfter('Sent', 0);
    await session.waitForNew('INBOX', 1, never);
    expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });
  });

  it('rejects when the connection is lost', async () => {
    const { client, session } = standIn();
    const waiting = session.waitForNew('INBOX', 60_000, never);
    setImmediate(() => client.emit('close'));
    await expect(waiting).rejects.toMatchObject({ code: 'mail_server_unreachable' });
  });
});
