import { ImapFlow } from 'imapflow';
import type { MailAccess } from './mail-reader.js';
import { mapImapError } from './mail-writer.js';
import { inFolder, search, sessionFor, type ThreadSession } from './thread-source.js';

/**
 * The long-lived IMAP connection behind the watcher (SPEC §6.4). Unlike a ThreadSession it stays
 * open: while nothing else is running, imapflow keeps it in IDLE. Read-only, like the backfill.
 */

export interface WatchSession extends ThreadSession {
  /** Uids above `uid`, ascending. */
  uidsAfter(folder: string, uid: number): Promise<number[]>;
  /** Uids received on or after that day, ascending. */
  uidsSince(folder: string, since: Date): Promise<number[]>;
  /**
   * Resolves when the server announces new mail in `folder`, after `ms`, or when `signal` aborts.
   * Mail announced since the last call resolves it at once. Rejects if the connection is lost.
   */
  waitForNew(folder: string, ms: number, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface WatchSource {
  /** Aborting `signal` closes the connection, also while it is still being opened. */
  connect(access: MailAccess, signal: AbortSignal): Promise<WatchSession>;
}

/** RFC 2177 wants IDLE restarted at least every 29 minutes. */
export const MAX_IDLE_MS = 28 * 60_000;

/** `signal` is the one the connection was opened with. Exported for tests (a stand-in client). */
export function watchSessionFor(client: ImapFlow): WatchSession {
  let closed = false;
  /** Folders with mail announced that no wait has reported yet. */
  const announced = new Set<string>();
  client.on('close', () => {
    closed = true;
  });
  client.on('exists', (e) => {
    if (e.count > e.prevCount) announced.add(e.path);
  });

  const lost = () => mapImapError({ code: 'ConnectionClosed' });

  /** Every IMAP failure becomes a fixed AppError: the provider's wording is never logged. */
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw mapImapError(err);
    }
  };
  const base = sessionFor(client);

  return {
    folders: () => guard(() => base.folders()),
    state: (folder) => guard(() => base.state(folder)),
    searchByMessageId: (folder, id) => guard(() => base.searchByMessageId(folder, id)),
    searchByIds: (folder, ids) => guard(() => base.searchByIds(folder, ids)),
    searchByGmThread: (folder, id) => guard(() => base.searchByGmThread(folder, id)),
    headers: (folder, uids) => guard(() => base.headers(folder, uids)),
    contents: (folder, uids) => guard(() => base.contents(folder, uids)),

    uidsAfter: (folder, uid) =>
      guard(() =>
        inFolder(client, folder, async () => {
          // `n:*` also matches the last message when its uid is below n.
          return (await search(client, { uid: `${uid + 1}:*` })).filter((u) => u > uid).sort((a, b) => a - b);
        }),
      ),

    uidsSince: (folder, since) =>
      guard(() => inFolder(client, folder, async () => (await search(client, { since })).sort((a, b) => a - b))),

    waitForNew: (folder, ms, signal) =>
      guard(async () => {
        if (closed) throw lost();
        if (!client.mailbox || client.mailbox.path !== folder) await client.mailboxOpen(folder, { readOnly: true });
        if (!announced.has(folder) && !signal.aborted && !closed) {
          await new Promise<void>((resolve) => {
            const onExists = () => {
              if (announced.has(folder)) done();
            };
            const done = () => {
              clearTimeout(timer);
              client.off('exists', onExists);
              client.off('close', done);
              signal.removeEventListener('abort', done);
              resolve();
            };
            const timer = setTimeout(done, ms);
            client.on('exists', onExists);
            client.on('close', done);
            signal.addEventListener('abort', done);
            // Left to itself imapflow starts IDLE only after some quiet seconds. The next command ends
            // it, so it isn't awaited.
            client.idle({ whenFree: true }).catch(() => {});
          });
        }
        announced.delete(folder);
        if (closed && !signal.aborted) throw lost();
      }),

    async close() {
      try {
        if (!closed) await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

export const imapWatchSource: WatchSource = {
  async connect(access, signal) {
    const client = new ImapFlow({
      host: access.provider.imap.host,
      port: access.provider.imap.port,
      secure: access.provider.imap.secure,
      auth: { user: access.provider.imapUser(access.address), pass: access.password },
      logger: false,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      // A quiet socket in IDLE is normal; imapflow sends a NOOP when this runs out.
      socketTimeout: 5 * 60_000,
      maxIdleTime: MAX_IDLE_MS,
    });
    client.on('error', () => {});
    const abort = () => client.close();
    signal.addEventListener('abort', abort, { once: true });
    client.once('close', () => signal.removeEventListener('abort', abort));
    try {
      signal.throwIfAborted();
      await client.connect();
    } catch (err) {
      client.close();
      throw mapImapError(err);
    }
    return watchSessionFor(client);
  },
};
