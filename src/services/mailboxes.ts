import { MongoServerError, ObjectId, type Db } from 'mongodb';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { isUserActive } from '../repositories/users.js';
import {
  deleteMailbox,
  findMailboxSecret,
  insertMailbox,
  listMailboxes,
  mailboxAddressTaken,
  type MailboxView,
} from '../repositories/mailboxes.js';
import { getProvider, type ProviderId } from '../providers/index.js';
import type { MailVerifier } from './mail-verify.js';

/**
 * Mailboxes — SPEC §2, §3. Routes validate input and call this; the credential handling lives here.
 */

export interface MailboxService {
  /**
   * Registers a mailbox. Order matters:
   * 1. a duplicate address is refused before any network login (409 mailbox_exists);
   * 2. IMAP and SMTP logins are tested (422 mailbox_login_failed, 502 mail_server_unreachable);
   * 3. only then is the app password encrypted and the mailbox stored.
   * So a failed login never leaves anything behind.
   */
  register(input: {
    userId: ObjectId;
    provider: ProviderId;
    address: string;
    appPassword: string;
    label: string | null;
  }): Promise<MailboxView>;
  list(userId: ObjectId): Promise<MailboxView[]>;
  /** false = no such mailbox for this user. */
  remove(userId: ObjectId, id: ObjectId): Promise<boolean>;
  /**
   * The mailbox's app password in plain text, for connecting to the provider (steps 6 to 9).
   * Returns null if the user has no such mailbox. Callers must never log or return it.
   */
  credentials(
    userId: ObjectId,
    id: ObjectId,
  ): Promise<{ provider: ProviderId; address: string; password: string } | null>;
}

/** Binds a ciphertext to its owner and record, so it can't be moved to another mailbox or user. */
function aadFor(userId: ObjectId, mailboxId: ObjectId): string {
  return `mailbox:${userId.toHexString()}:${mailboxId.toHexString()}`;
}

export function createMailboxService(
  db: Db,
  config: AppConfig,
  verify: MailVerifier,
  log: FastifyBaseLogger,
): MailboxService {
  const exists = () => new AppError(409, 'mailbox_exists', 'You have already registered this address');

  return {
    async register({ userId, provider: providerId, address, appPassword, label }) {
      if (await mailboxAddressTaken(db, userId, address)) throw exists();

      const provider = getProvider(providerId);
      const password = provider.normalizePassword(appPassword);
      try {
        await verify({ provider, address, password });
      } catch (err) {
        if (err instanceof AppError) {
          // Only the fixed code and protocol are logged, never the address or what the server said.
          log.warn({ userId: userId.toHexString(), provider: providerId, code: err.code, details: err.details }, 'mailbox login test failed');
        }
        throw err;
      }

      const _id = new ObjectId();
      try {
        const view = await insertMailbox(db, {
          _id,
          userId,
          provider: providerId,
          address,
          credEnc: encryptSecret(config.credentialsKey, password, aadFor(userId, _id)),
          label,
          createdAt: new Date(),
        });
        // The account may have been disabled or deleted while the provider was answering: keep nothing.
        if (!(await isUserActive(db, userId))) {
          await deleteMailbox(db, userId, _id);
          throw new AppError(401, 'unauthorized', 'This account is no longer active');
        }
        log.info({ userId: userId.toHexString(), mailboxId: view.id, provider: providerId }, 'mailbox registered');
        return view;
      } catch (err) {
        // Two registrations of one address racing past the check above: the unique index decides.
        if (err instanceof MongoServerError && err.code === 11000) throw exists();
        throw err;
      }
    },

    list: (userId) => listMailboxes(db, userId),

    async remove(userId, id) {
      const removed = await deleteMailbox(db, userId, id);
      if (removed) log.info({ userId: userId.toHexString(), mailboxId: id.toHexString() }, 'mailbox removed');
      return removed;
    },

    async credentials(userId, id) {
      const doc = await findMailboxSecret(db, userId, id);
      if (!doc) return null;
      return {
        provider: doc.provider,
        address: doc.address,
        password: decryptSecret(config.credentialsKey, doc.credEnc, aadFor(userId, id)),
      };
    },
  };
}
