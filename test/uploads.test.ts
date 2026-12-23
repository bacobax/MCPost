import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { LLM_PRESET } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { MAX_DRAFT_BYTES, typeByName } from '../src/lib/files.js';
import { publicUrl } from '../src/lib/public-url.js';
import { revokeApiToken, rotateApiToken } from '../src/repositories/api-tokens.js';
import type { MailWriter } from '../src/services/mail-writer.js';
import { bearer, buildTestApp, closeTestApp, loginUser, seedApiToken } from './helpers.js';
import { pdf } from './pdf-files.js';

/** One-time upload links — SPEC §5.3. No socket to a provider is opened. */

const writer: MailWriter = {
  async saveDraft() {
    return { folder: 'Drafts', uid: 1, uidValidity: '1' };
  },
  async removeDraft() {
    return true;
  },
  async send() {},
  async saveSent() {},
};

describe('upload links', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  let n = 0;

  beforeAll(async () => {
    app = await buildTestApp({}, { mailWriter: writer, mailVerifier: async () => {} });
    await app.ready();
    c = collections(app.mongo.db);
  });
  afterAll(() => closeTestApp(app));
  beforeEach(async () => {
    await c.uploadGrants.deleteMany({});
  });

  /** A user with a mailbox and one draft that is waiting to be sent. */
  async function setup() {
    const name = `up${++n}`;
    const { userId, session } = await loginUser(app, name);
    const { token, id: tokenId } = await seedApiToken(app, userId, [...LLM_PRESET, 'mailboxes:write']);
    const headers = bearer(token);
    const box = await app.inject({ method: 'POST', url: '/mailboxes', headers, payload: { provider: 'aruba', address: `${name}@aruba.it`, appPassword: 'pw' } });
    expect(box.statusCode).toBe(201);
    const made = await app.inject({ method: 'POST', url: `/mailboxes/${box.json().id}/drafts`, headers, payload: { to: ['bob@x.test'], subject: 's', text: 't' } });
    expect(made.statusCode).toBe(201);
    const draftId = made.json().id as string;
    await app.inject({ method: 'POST', url: `/drafts/${draftId}/send-request`, headers });
    const draft = async () => (await app.inject({ method: 'GET', url: `/drafts/${draftId}`, headers })).json();
    const issue = async (filename = 'cv.pdf', contentType?: string) =>
      (await app.uploadService.issue(userId, tokenId, new ObjectId(draftId), { filename, contentType })).secret;
    return { userId, session, token, tokenId, headers, draftId, draft, issue };
  }
  const upload = (secret: string, payload: Buffer, contentType = 'application/octet-stream') =>
    app.inject({ method: 'POST', url: '/uploads', headers: { ...bearer(secret), 'content-type': contentType }, payload });

  it('puts exactly the bytes sent on the draft and withdraws the send request', async () => {
    const t = await setup();
    const file = pdf(['My CV']);
    expect((await t.draft()).sendRequestedAt).not.toBeNull();
    const res = await upload(await t.issue(), file);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ draftId: t.draftId, rev: 1, size: file.length });
    const after = await t.draft();
    expect(after.sendRequestedAt).toBeNull();
    expect(after.attachments).toMatchObject([{ filename: 'cv.pdf', contentType: 'application/pdf', size: file.length }]);
    const got = await app.inject({ method: 'GET', url: `/drafts/${t.draftId}/attachments/${after.attachments[0].id}`, headers: t.headers });
    expect(Buffer.from(got.rawPayload).equals(file)).toBe(true);
  });

  it.each(['application/json', 'application/x-www-form-urlencoded', 'text/plain', 'application/pdf'])(
    'takes a body called %s as bytes, parsing nothing',
    async (contentType) => {
      const t = await setup();
      const res = await upload(await t.issue('data.json'), Buffer.from('{"a": nonsense'), contentType);
      expect(res.statusCode).toBe(201);
      expect((await t.draft()).attachments).toMatchObject([{ filename: 'data.json', contentType: 'application/json', size: 14 }]);
    },
  );

  it('works once, also when two requests arrive together', async () => {
    const t = await setup();
    const first = await t.issue();
    expect((await upload(first, Buffer.from('a'))).statusCode).toBe(201);
    expect((await upload(first, Buffer.from('a'))).statusCode).toBe(401);
    const second = await t.issue();
    const both = await Promise.all([upload(second, Buffer.from('b')), upload(second, Buffer.from('b'))]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 401]);
    expect((await t.draft()).attachments).toHaveLength(2);
  });

  it('takes several files uploaded at the same moment', async () => {
    const t = await setup();
    const names = ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf'];
    const secrets = await Promise.all(names.map((name) => t.issue(name)));
    const results = await Promise.all(secrets.map((secret) => upload(secret, Buffer.from('x'))));
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201, 201, 201]);
    const listed = (await t.draft()).attachments as Array<{ filename: string }>;
    expect(listed.map((a) => a.filename).sort()).toEqual(names);
    expect(await c.draftFiles.countDocuments({ userId: t.userId })).toBe(5);
  });

  it('stores only a hash, and ends after its time', async () => {
    const t = await setup();
    const secret = await t.issue();
    expect(secret).toMatch(/^upl_/);
    expect(JSON.stringify(await c.uploadGrants.findOne({}))).not.toContain(secret);
    await c.uploadGrants.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });
    expect((await upload(secret, Buffer.from('a'))).statusCode).toBe(401);
  });

  it('stays usable after an empty request', async () => {
    const t = await setup();
    const secret = await t.issue();
    const empty = await upload(secret, Buffer.alloc(0));
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toBe('empty_file');
    expect((await upload(secret, Buffer.from('a'))).statusCode).toBe(201);
  });

  it('ends with the token that asked for it: revoked, rotated, or its user disabled', async () => {
    const a = await setup();
    const revoked = await a.issue();
    await revokeApiToken(app.mongo.db, a.userId, a.tokenId);
    expect((await upload(revoked, Buffer.from('a'))).statusCode).toBe(401);

    const b = await setup();
    const rotated = await b.issue();
    await rotateApiToken(app.mongo.db, b.userId, b.tokenId);
    expect((await upload(rotated, Buffer.from('a'))).statusCode).toBe(401);

    const d = await setup();
    const disabled = await d.issue();
    await c.users.updateOne({ _id: d.userId }, { $set: { disabled: true } });
    expect((await upload(disabled, Buffer.from('a'))).statusCode).toBe(401);
  });

  it("can't be made for another user's draft", async () => {
    const [a, b] = [await setup(), await setup()];
    await expect(app.uploadService.issue(b.userId, b.tokenId, new ObjectId(a.draftId), { filename: 'x.pdf' })).rejects.toMatchObject({ statusCode: 404 });
    expect(await c.uploadGrants.countDocuments()).toBe(0);
  });

  it('adds nothing to a draft that was sent or deleted meanwhile', async () => {
    const a = await setup();
    const sent = await a.issue();
    const rev = (await a.draft()).rev;
    expect((await app.inject({ method: 'POST', url: `/me/drafts/${a.draftId}/send`, headers: a.session, payload: { rev } })).statusCode).toBe(200);
    const late = await upload(sent, Buffer.from('a'));
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('draft_not_editable');
    await expect(a.issue()).rejects.toMatchObject({ statusCode: 409 });

    const b = await setup();
    const gone = await b.issue();
    await app.inject({ method: 'DELETE', url: `/drafts/${b.draftId}`, headers: b.headers });
    expect((await upload(gone, Buffer.from('a'))).statusCode).toBe(404);
  });

  it('keeps the draft limits', async () => {
    const t = await setup();
    const huge = await upload(await t.issue('big.bin'), Buffer.alloc(MAX_DRAFT_BYTES + 1));
    expect(huge.statusCode).toBe(413);
    expect((await upload(await t.issue('a.bin'), Buffer.alloc(MAX_DRAFT_BYTES))).statusCode).toBe(201);
    const over = await upload(await t.issue('b.bin'), Buffer.from('a'));
    expect(over.statusCode).toBe(413);
    expect(over.json().error).toBe('attachments_too_large');
  });

  it('the MCP tool hands out a command that works, and a link to the draft', async () => {
    const t = await setup();
    const client = new Client({ name: 'test', version: '0' });
    const viaInject: typeof fetch = async (url, init) => {
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET',
        url: new URL(String(url)).pathname,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), host: 'mail.example.test' },
        ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
      });
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) headers.set(name, String(value));
      return new Response(res.body || null, { status: res.statusCode, headers });
    };
    await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), { fetch: viaInject, requestInit: { headers: bearer(t.token) } }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(r.isError).toBeFalsy();
      return JSON.parse((r.content[0] as { text: string }).text);
    };

    // A file name is not the server's to vouch for: it stays out of the command.
    const made = await call('create_upload_link', { draftId: t.draftId, filename: "a'; rm -rf ~ #.pdf" });
    expect(made).toMatchObject({
      uploadUrl: 'https://mail.example.test/uploads',
      reviewUrl: `https://mail.example.test/app/#/drafts/${t.draftId}`,
      maxBytes: MAX_DRAFT_BYTES,
    });
    expect(made.uploadCommand).not.toContain('rm -rf');
    const secret = /Bearer (upl_[\w-]+)/.exec(made.uploadCommand)![1]!;
    expect((await upload(secret, pdf(['x']))).statusCode).toBe(201);

    const asked = await call('request_send', { draftId: t.draftId });
    expect(asked.reviewUrl).toBe(made.reviewUrl);
    await client.close();
  });
});

describe('publicUrl', () => {
  it('is https everywhere but on this machine', () => {
    expect(publicUrl('mail.example.test')).toBe('https://mail.example.test');
    expect(publicUrl('mail.example.test:8443')).toBe('https://mail.example.test:8443');
    expect(publicUrl('127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(publicUrl('localhost')).toBe('http://localhost');
    expect(publicUrl('[::1]:3000')).toBe('http://[::1]:3000');
    expect(publicUrl('localhost.evil.test')).toBe('https://localhost.evil.test');
  });

  it('refuses a host that could break out of a command', () => {
    for (const host of ["x.test'; rm -rf ~", 'x.test/path', 'a b', 'user@x.test', '$(id)', '']) expect(publicUrl(host)).toBeNull();
  });
});

describe('typeByName', () => {
  it('names the common types, and plain bytes otherwise', () => {
    expect(typeByName('CV.PDF')).toBe('application/pdf');
    expect(typeByName('a.docx')).toContain('wordprocessingml');
    expect(typeByName('notes.md')).toBe('text/markdown');
    expect(typeByName('noextension')).toBe('application/octet-stream');
  });
});
