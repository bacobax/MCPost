import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SMTPServer } from 'smtp-server';
import { AppError } from '../src/lib/errors.js';
import { renderDraft, renderForSend, type RenderInput } from '../src/lib/draft-render.js';
import { getProvider, type MailProvider } from '../src/providers/index.js';
import { imapMailWriter } from '../src/services/mail-writer.js';

/** The real renderer and SMTP sender (SPEC §5), against a local fake SMTP server. No provider is contacted. */

const USER = 'alice@example.test';
const PASSWORD = 'correct-app-password';
const draft: RenderInput = {
  from: USER, to: ['bob@example.test'], cc: ['cy@example.test'], bcc: ['hidden@example.test'],
  subject: 'Grüße ✓', text: 'Héllo\nSecond line', messageId: '<id1@example.test>',
  inReplyTo: '<orig@example.test>', references: ['<root@example.test>', '<orig@example.test>'],
  date: new Date('2026-01-01T10:00:00Z'),
};

describe('draft rendering', () => {
  it('the draft copy keeps Bcc and every header; the sent message drops Bcc', async () => {
    const copy = (await renderDraft(draft)).toString('utf8');
    const out = (await renderForSend(draft)).toString('utf8');
    for (const text of [copy, out]) {
      expect(text).toContain('Message-ID: <id1@example.test>');
      expect(text).toContain('In-Reply-To: <orig@example.test>');
      expect(text).toContain('References: <root@example.test> <orig@example.test>');
      expect(text).toContain('To: bob@example.test');
      expect(text).toContain('Cc: cy@example.test');
      expect(text).toMatch(/Subject: =\?UTF-8\?/); // non-ASCII subject is encoded, not raw
    }
    expect(copy).toContain('Bcc: hidden@example.test');
    expect(out).not.toMatch(/hidden@example\.test/i);
  });
});

describe('imapMailWriter.send (real SMTP, local server)', () => {
  const received: Array<{ from: string; to: string[]; data: string }> = [];
  let server: SMTPServer;
  let port: number;

  beforeAll(async () => {
    server = new SMTPServer({
      authOptional: false, allowInsecureAuth: true, disabledCommands: ['STARTTLS'], logger: false,
      onAuth(auth, _s, cb) {
        if (auth.username === USER && auth.password === PASSWORD) cb(null, { user: auth.username });
        else cb(new Error('Invalid login'));
      },
      onRcptTo(addr, _s, cb) {
        if (addr.address.startsWith('reject@')) return cb(Object.assign(new Error('mailbox unavailable'), { responseCode: 550 }));
        cb();
      },
      onData(stream, session, cb) {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => {
          received.push({ from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '', to: session.envelope.rcptTo.map((r) => r.address), data: Buffer.concat(chunks).toString('utf8') });
          cb();
        });
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const at = (p: number): MailProvider => ({ ...getProvider('gmail'), smtp: { host: '127.0.0.1', port: p, secure: false } });
  const access = (password = PASSWORD, p = port) => ({ provider: at(p), address: USER, password });
  const fail = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e as AppError);

  it('delivers the message to every envelope recipient, Bcc included, without a Bcc header', async () => {
    received.length = 0;
    await imapMailWriter.send(access(), { raw: await renderForSend(draft), envelopeTo: ['bob@example.test', 'cy@example.test', 'hidden@example.test'] });
    expect(received).toHaveLength(1);
    expect(received[0]?.from).toBe(USER);
    expect(received[0]?.to.sort()).toEqual(['bob@example.test', 'cy@example.test', 'hidden@example.test']);
    expect(received[0]?.data).toContain('Message-ID: <id1@example.test>');
    expect(received[0]?.data).not.toMatch(/hidden@example\.test/i);
  });

  it('a wrong password is a 422 mailbox_login_failed; a refused recipient is a 422 send_rejected', async () => {
    const raw = await renderForSend(draft);
    expect(await fail(imapMailWriter.send(access('wrong'), { raw, envelopeTo: ['bob@example.test'] }))).toMatchObject({ statusCode: 422, code: 'mailbox_login_failed' });
    expect(await fail(imapMailWriter.send(access(), { raw, envelopeTo: ['reject@example.test'] }))).toMatchObject({ statusCode: 422, code: 'send_rejected' });
  });

  it('an unreachable server is a fixed 502 that never echoes the password', async () => {
    const srv = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const closed = (srv.address() as AddressInfo).port;
    await new Promise((r) => srv.close(r));
    const err = await fail(imapMailWriter.send(access('pw-secret', closed), { raw: await renderForSend(draft), envelopeTo: ['bob@example.test'] }));
    expect(err).toMatchObject({ statusCode: 502, code: 'mail_server_unreachable' });
    expect(JSON.stringify(err)).not.toContain('pw-secret');
  });
});
