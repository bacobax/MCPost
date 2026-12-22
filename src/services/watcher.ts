import type { FastifyBaseLogger } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import type { AppConfig } from '../config.js';
import type { ThreadDoc } from '../db/collections.js';
import { AppError } from '../lib/errors.js';
import type { EventBus } from '../lib/events.js';
import { getProvider, watchFolders } from '../providers/index.js';
import { addThreadMessage, findThreadsForMessage, hasActiveThread, listWatchedMailboxes } from '../repositories/threads.js';
import { isUserActive } from '../repositories/users.js';
import { advance, openCursor } from '../repositories/watch-state.js';
import type { MailboxService } from './mailboxes.js';
import type { ThreadHeader } from './thread-source.js';
import { MESSAGE_ID } from './threads.js';
import type { WatchSession, WatchSource } from './watch-source.js';

/**
 * The watcher — SPEC §6.4. One worker per mailbox that has an active thread: it holds one IMAP
 * connection, reads what is new in the watched folders, then waits (IDLE) for more.
 *
 * Whether a mailbox should be watched is decided in one place, `sync`, from what the database says.
 * Callers tell it that something changed; they never start or stop a worker themselves. A worker
 * ends only when `sync` or `stop` aborts it, so there is no window where it quits on its own.
 */

export interface Watcher {
  /** Starts, stops or wakes the mailbox's worker. Never throws and never waits for the mail server. */
  sync(userId: ObjectId, mailboxId: ObjectId): Promise<void>;
  /** `sync` for every mailbox of a user (disabled or enabled again). */
  syncUser(userId: ObjectId): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** true while a connection to the mailbox is open. */
  isWatching(mailboxId: string): boolean;
}

interface Worker {
  stop: AbortController;
  /** Aborted to cut a wait short; replaced each time. */
  wake: AbortController;
  connected: boolean;
  done: Promise<void>;
}

const BATCH = 50;
const MAX_RETRY_MS = 5 * 60_000;
/** A refused login won't fix itself quickly, and repeating it can get the account locked. */
const LOGIN_RETRY_MS = 30 * 60_000;
/** A connection that lasted this long was fine: start the backoff over. */
const STABLE_MS = 60_000;

/** Waits, or less if the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

const validIds = (values: Array<string | null>) => values.filter((v): v is string => v !== null && MESSAGE_ID.test(v));

/** One thread only, the same one every time: by its own id, then what it replies to, then Gmail's grouping. */
function choose(threads: ThreadDoc[], h: ThreadHeader): ThreadDoc | undefined {
  const holding = (id: string | null) => (id === null ? undefined : threads.find((t) => t.knownMessageIds.includes(id)));
  for (const id of [h.messageId, h.inReplyTo, ...[...h.references].reverse()]) {
    const found = holding(id);
    if (found) return found;
  }
  return threads[0];
}

export function createWatcher(
  db: Db,
  mailboxes: MailboxService,
  source: WatchSource,
  events: EventBus,
  log: FastifyBaseLogger,
  config: AppConfig['watcher'],
): Watcher {
  const workers = new Map<string, Worker>();
  /** Calls to sync for one mailbox run one after another. */
  const queue = new Map<string, Promise<void>>();
  let stopped = false;

  async function wanted(userId: ObjectId, mailboxId: ObjectId): Promise<boolean> {
    return (await isUserActive(db, userId)) && (await hasActiveThread(db, userId, mailboxId));
  }

  async function addMessage(session: WatchSession, userId: ObjectId, mailboxId: ObjectId, folder: string, header: ThreadHeader) {
    const ids = validIds([header.messageId, header.inReplyTo, ...header.references]);
    const threads = await findThreadsForMessage(db, userId, mailboxId, { messageIds: ids, gmThreadId: header.gmThreadId });
    const thread = choose(threads, header);
    if (!thread) return;

    const [content] = await session.contents(folder, [header.uid]);
    if (!content) return; // gone between the two fetches
    const added = await addThreadMessage(
      db,
      thread,
      {
        ...content,
        _id: new ObjectId(),
        threadId: thread._id,
        userId,
        mailboxId,
        folder,
        messageId: header.messageId,
        inReplyTo: header.inReplyTo,
        references: header.references,
      },
      ids,
    );
    if (!added) return;
    log.info({ userId: userId.toHexString(), threadId: thread._id.toHexString() }, 'message added to thread');
    events.emit('thread.message_added', {
      threadId: thread._id.toHexString(),
      mailboxId: mailboxId.toHexString(),
      subject: content.subject,
      from: content.from,
      date: content.date?.toISOString() ?? null,
      snippet: content.text.slice(0, 200),
    });
  }

  /** Reads what is new in one folder. The cursor moves only after a batch has been written. */
  async function scan(session: WatchSession, userId: ObjectId, mailboxId: ObjectId, folder: string, signal: AbortSignal) {
    // A rewind during the scan makes `advance` refuse: start again from the new position.
    for (;;) {
      const state = await session.state(folder);
      const cursor = await openCursor(db, userId, mailboxId, {
        folder,
        uidValidity: state.uidValidity,
        lastUid: state.uidNext - 1,
        scannedAt: new Date(),
      });
      if (!cursor) return;
      const startedAt = new Date();
      const rebuilt = cursor.uidValidity !== state.uidValidity;
      // A rebuilt folder has new uids: read again by date (a day of margin); repeats are recognised.
      const uids = rebuilt
        ? await session.uidsSince(folder, new Date(cursor.scannedAt.getTime() - 86_400_000))
        : await session.uidsAfter(folder, cursor.lastUid);

      let rewound = false;
      for (let i = 0; i < uids.length && !rewound; i += BATCH) {
        if (signal.aborted) return;
        const batch = uids.slice(i, i + BATCH);
        const headers = (await session.headers(folder, batch)).sort((a, b) => a.uid - b.uid);
        for (const header of headers) {
          if (signal.aborted) return;
          if (!header.draft) await addMessage(session, userId, mailboxId, folder, header);
        }
        // A rebuilt folder keeps its old cursor until it has been read to the end.
        if (!rebuilt) rewound = !(await advance(db, cursor, { lastUid: batch.at(-1)!, uidValidity: state.uidValidity, scannedAt: startedAt }));
      }
      if (rewound) continue;
      const last = uids.at(-1) ?? (rebuilt ? 0 : cursor.lastUid);
      const lastUid = rebuilt ? Math.max(last, state.uidNext - 1) : last;
      if (await advance(db, cursor, { lastUid, uidValidity: state.uidValidity, scannedAt: startedAt })) return;
    }
  }

  async function run(userId: ObjectId, mailboxId: ObjectId, worker: Worker): Promise<void> {
    const signal = worker.stop.signal;
    let failures = 0;
    while (!signal.aborted) {
      let session: WatchSession | undefined;
      let since = 0;
      let wait = 0;
      try {
        const creds = await mailboxes.credentials(userId, mailboxId);
        if (!creds) throw new AppError(404, 'not_found', 'Mailbox not found');
        const provider = getProvider(creds.provider);
        session = await source.connect({ provider, address: creds.address, password: creds.password }, signal);
        since = Date.now();
        worker.connected = true;
        const folders = watchFolders(provider, await session.folders());
        const idle = folders.at(-1)!;
        while (!signal.aborted) {
          // Taken before scanning, so a wake that comes during the scan isn't lost.
          const woken = (worker.wake = new AbortController()).signal;
          // Checked again here: nothing is read for a user disabled since the last `sync`.
          if (await wanted(userId, mailboxId)) {
            for (const folder of folders) await scan(session, userId, mailboxId, folder, signal);
          }
          await session.waitForNew(idle, config.pollSeconds * 1000, AbortSignal.any([signal, woken]));
        }
      } catch (err) {
        if (signal.aborted) return;
        failures = since && Date.now() - since >= STABLE_MS ? 1 : failures + 1;
        const code = err instanceof AppError ? err.code : 'internal_error';
        wait =
          code === 'mailbox_login_failed'
            ? LOGIN_RETRY_MS
            : Math.min(MAX_RETRY_MS, config.retryMs * 2 ** (failures - 1)) * (1 + Math.random() / 4);
        // The code only: never the address or what the server said.
        log.warn({ mailboxId: mailboxId.toHexString(), code, retryMs: Math.round(wait) }, 'mailbox watcher failed; retrying');
      } finally {
        worker.connected = false;
        await session?.close().catch(() => {});
      }
      if (wait) await pause(wait, signal);
    }
  }

  async function halt(key: string): Promise<void> {
    const worker = workers.get(key);
    if (!worker) return;
    workers.delete(key);
    worker.stop.abort();
    await worker.done;
  }

  async function reconcile(userId: ObjectId, mailboxId: ObjectId): Promise<void> {
    const key = mailboxId.toHexString();
    if (stopped || !(await wanted(userId, mailboxId))) return halt(key);
    const running = workers.get(key);
    if (running) return running.wake.abort();
    const worker: Worker = { stop: new AbortController(), wake: new AbortController(), connected: false, done: Promise.resolve() };
    workers.set(key, worker);
    worker.done = run(userId, mailboxId, worker).catch(() => {
      log.error({ mailboxId: key }, 'mailbox watcher stopped unexpectedly');
      if (workers.get(key) === worker) workers.delete(key);
    });
  }

  const watcher: Watcher = {
    sync(userId, mailboxId) {
      if (!config.enabled) return Promise.resolve();
      const key = mailboxId.toHexString();
      const next = (queue.get(key) ?? Promise.resolve())
        .then(() => reconcile(userId, mailboxId))
        .catch(() => log.error({ mailboxId: key }, 'could not update the mailbox watcher'));
      queue.set(key, next);
      return next;
    },

    async syncUser(userId) {
      if (!config.enabled) return;
      for (const m of await mailboxes.list(userId)) await watcher.sync(userId, new ObjectId(m.id));
    },

    async start() {
      if (!config.enabled) return;
      stopped = false;
      for (const m of await listWatchedMailboxes(db)) await watcher.sync(m.userId, m.mailboxId);
    },

    async stop() {
      stopped = true;
      await Promise.all(queue.values());
      await Promise.all([...workers.keys()].map(halt));
    },

    isWatching: (mailboxId) => workers.get(mailboxId)?.connected ?? false,
  };
  return watcher;
}
