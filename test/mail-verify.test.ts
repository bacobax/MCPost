import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SMTPServer } from 'smtp-server';
import { AppError } from '../src/lib/errors.js';
import type { MailProvider } from '../src/providers/index.js';
import { verifyMailLogin } from '../src/services/mail-verify.js';

/**
 * The real IMAP + SMTP login test (SPEC §3), run against local fake servers on 127.0.0.1.
 * It never contacts Gmail or Aruba. The providers' own hosts are checked in providers.test.ts.
 */

const USER = 'alice@example.test';
const PASSWORD = 'correct-app-password';

/** A tiny IMAP server: greets, answers CAPABILITY, accepts one LOGIN, says BYE on LOGOUT. */
function startFakeImap(): Promise<{ port: number; logins: string[]; close: () => Promise<void> }> {
  const logins: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('* OK IMAP4rev1 fake server ready\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag = '*', command = '', ...args] = line.split(' ');
        switch (command.toUpperCase()) {
          case 'CAPABILITY':
            socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
            break;
          case 'LOGIN': {
            const [user, pass] = args.map((a) => a.replace(/^"|"$/g, ''));
            logins.push(`${user}`);
            socket.write(
              user === USER && pass === PASSWORD
                ? `${tag} OK [CAPABILITY IMAP4rev1] logged in\r\n`
                : `${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n`,
            );
            break;
          }
          case 'LOGOUT':
            socket.write(`* BYE bye\r\n${tag} OK logged out\r\n`);
            socket.end();
            break;
          default:
            socket.write(`${tag} OK\r\n`);
        }
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        logins,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      }),
    ),
  );
}

function startFakeSmtp(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = new SMTPServer({
    authOptional: false,
    allowInsecureAuth: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onAuth(auth, _session, callback) {
      if (auth.username === USER && auth.password === PASSWORD) callback(null, { user: auth.username });
      else callback(new Error('Invalid login'));
    },
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.server.address() as AddressInfo).port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      }),
    ),
  );
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

const providerAt = (imapPort: number, smtpPort: number): MailProvider => ({
  id: 'gmail',
  imap: { host: '127.0.0.1', port: imapPort, secure: false },
  smtp: { host: '127.0.0.1', port: smtpPort, secure: false },
  auth: 'app-password',
  savesSentCopy: false,
    nativeThreads: false,
  normalizePassword: (p) => p,
});

async function failure(promise: Promise<void>): Promise<AppError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
  throw new Error('expected the login test to fail');
}

describe('verifyMailLogin (real IMAP and SMTP clients, local fake servers)', () => {
  let imap: Awaited<ReturnType<typeof startFakeImap>>;
  let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;

  beforeAll(async () => {
    [imap, smtp] = await Promise.all([startFakeImap(), startFakeSmtp()]);
  });
  afterAll(async () => {
    await Promise.all([imap.close(), smtp.close()]);
  });

  it('resolves when both logins work, and logs in with the full address', async () => {
    imap.logins.length = 0;
    await expect(
      verifyMailLogin({ provider: providerAt(imap.port, smtp.port), address: USER, password: PASSWORD }),
    ).resolves.toBeUndefined();
    expect(imap.logins).toEqual([USER]);
  });

  it('a refused IMAP login → 422 mailbox_login_failed (imap), without the password', async () => {
    const err = await failure(
      verifyMailLogin({ provider: providerAt(imap.port, smtp.port), address: USER, password: 'wrong-password' }),
    );
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('mailbox_login_failed');
    expect(err.details).toMatchObject({ protocol: 'imap' });
    expect(JSON.stringify([err.message, err.details])).not.toContain('wrong-password');
  });

  it('a refused SMTP login (IMAP is fine) → 422 mailbox_login_failed (smtp)', async () => {
    // An SMTP server that refuses every login, next to an IMAP server that accepts this one.
    const picky = new SMTPServer({
      authOptional: false,
      allowInsecureAuth: true,
      disabledCommands: ['STARTTLS'],
      logger: false,
      onAuth: (_auth, _session, callback) => callback(new Error('Invalid login')),
    });
    const port = await new Promise<number>((resolve) =>
      picky.listen(0, '127.0.0.1', () => resolve((picky.server.address() as AddressInfo).port)),
    );
    try {
      const err = await failure(
        verifyMailLogin({ provider: providerAt(imap.port, port), address: USER, password: PASSWORD }),
      );
      expect(err.statusCode).toBe(422);
      expect(err.code).toBe('mailbox_login_failed');
      expect(err.details).toMatchObject({ protocol: 'smtp', reason: 'EAUTH' });
    } finally {
      await new Promise<void>((r) => picky.close(() => r()));
    }
  });

  it('an unreachable IMAP server → 502 mail_server_unreachable (imap)', async () => {
    const err = await failure(
      verifyMailLogin({ provider: providerAt(await closedPort(), smtp.port), address: USER, password: PASSWORD }),
    );
    expect(err.statusCode).toBe(502);
    expect(err.code).toBe('mail_server_unreachable');
    expect(err.details).toMatchObject({ protocol: 'imap' });
  });

  it('an unreachable SMTP server (IMAP is fine) → 502 mail_server_unreachable (smtp)', async () => {
    const err = await failure(
      verifyMailLogin({ provider: providerAt(imap.port, await closedPort()), address: USER, password: PASSWORD }),
    );
    expect(err.statusCode).toBe(502);
    expect(err.code).toBe('mail_server_unreachable');
    expect(err.details).toMatchObject({ protocol: 'smtp', reason: expect.stringMatching(/^E[A-Z]+$/) });
  });

  it('error messages are fixed text: no address, host or server wording', async () => {
    const err = await failure(
      verifyMailLogin({ provider: providerAt(imap.port, smtp.port), address: USER, password: 'nope' }),
    );
    const text = JSON.stringify([err.message, err.details]);
    expect(text).not.toContain(USER);
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('invalid credentials');
  });
});
