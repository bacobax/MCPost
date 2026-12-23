import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { AppError } from '../lib/errors.js';
import type { MailProvider } from '../providers/index.js';

/**
 * Tries to log in to a mailbox over IMAP and SMTP before it is saved (SPEC §3).
 * Nothing is read or sent; the connections are opened and closed.
 *
 * Errors are mapped to fixed messages. The provider's own error text can quote the command or the
 * server's answer, so it is never returned or logged: only a short error code (`EAUTH`,
 * `ECONNREFUSED`, …) goes into `details.reason`.
 *  - login refused        → 422 mailbox_login_failed
 *  - server not reachable → 502 mail_server_unreachable
 */

export interface MailVerifyInput {
  provider: MailProvider;
  /** The full address: the SMTP user name. The provider derives the IMAP one from it. */
  address: string;
  /** Already normalised by the provider adapter. */
  password: string;
}

/** Throws an AppError if either login fails. Injectable, so tests never open a socket. */
export type MailVerifier = (input: MailVerifyInput) => Promise<void>;

const CONNECT_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 20_000;

function reasonOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z_]{2,40}$/.test(code) ? code : undefined;
}

function loginFailed(protocol: 'imap' | 'smtp', reason?: string): AppError {
  return new AppError(422, 'mailbox_login_failed', `The ${protocol.toUpperCase()} login was refused: check the address and the app password`, {
    protocol,
    ...(reason ? { reason } : {}),
  });
}

function unreachable(protocol: 'imap' | 'smtp', reason?: string): AppError {
  return new AppError(502, 'mail_server_unreachable', `Could not reach the ${protocol.toUpperCase()} server`, {
    protocol,
    ...(reason ? { reason } : {}),
  });
}

async function verifyImap({ provider, address, password }: MailVerifyInput): Promise<void> {
  const client = new ImapFlow({
    host: provider.imap.host,
    port: provider.imap.port,
    secure: provider.imap.secure,
    auth: { user: provider.imapUser(address), pass: password },
    logger: false, // the default logger prints protocol traffic
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  });
  // imapflow emits 'error' for socket problems; without a listener that would crash the process.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (err) {
    client.close();
    const authFailed = (err as { authenticationFailed?: unknown } | null)?.authenticationFailed === true;
    throw authFailed ? loginFailed('imap') : unreachable('imap', reasonOf(err));
  }
  try {
    await client.logout();
  } catch {
    client.close();
  }
}

async function verifySmtp({ provider, address, password }: MailVerifyInput): Promise<void> {
  const transport = nodemailer.createTransport({
    host: provider.smtp.host,
    port: provider.smtp.port,
    secure: provider.smtp.secure,
    requireTLS: provider.smtp.requireTLS === true,
    auth: { user: address, pass: password },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    logger: false,
    debug: false,
  });
  try {
    await transport.verify();
  } catch (err) {
    const reason = reasonOf(err);
    throw reason === 'EAUTH' ? loginFailed('smtp', reason) : unreachable('smtp', reason);
  } finally {
    transport.close();
  }
}

/** The real verifier: IMAP first, then SMTP. */
export const verifyMailLogin: MailVerifier = async (input) => {
  await verifyImap(input);
  await verifySmtp(input);
};
