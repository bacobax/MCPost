import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { collections } from '../src/db/collections.js';
import { MAX_CONTACTS } from '../src/services/contacts.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser } from './helpers.js';

/** Contacts — SPEC §5.4. Scopes are covered by auth-matrix and api-token-guard, the tools by mcp.test. */
describe('contacts', () => {
  let app: FastifyInstance;
  let c: ReturnType<typeof collections>;
  let ann: { userId: ObjectId; headers: { authorization: string } };
  let bob: typeof ann;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
    c = collections(app.mongo.db);
    const user = async (name: string) => {
      const userId = await seedUser(app, name);
      return { userId, headers: bearer((await seedApiToken(app, userId, ['contacts:read', 'contacts:write'])).token) };
    };
    ann = await user('ann');
    bob = await user('bob');
  });
  afterAll(() => closeTestApp(app));
  beforeEach(() => c.contacts.deleteMany({}));

  const save = (name: unknown, email: unknown, who = ann, more: object = {}) =>
    app.inject({ method: 'PUT', url: '/contacts', headers: who.headers, payload: { name, email, ...more } });
  const list = async (query: Record<string, string> = {}, who = ann) => {
    const res = await app.inject({ method: 'GET', url: '/contacts', headers: who.headers, query });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { items: Array<{ name: string; email: string }>; total: number };
  };
  const names = async (query: string) => (await list({ query })).items.map((i) => i.name);

  it('§5.4 creates a contact, then changes its address and says which one it replaced', async () => {
    const first = await save('  Marco   Rossi ', 'Marco@X.test');
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{24}$/),
      name: 'Marco Rossi',
      email: 'marco@x.test',
      approved: false,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      created: true,
      previousEmail: null,
    });

    const same = await save('Marco Rossi', 'MARCO@x.test');
    expect(same.statusCode).toBe(200);
    expect(same.json()).toMatchObject({ created: false, previousEmail: null });

    const changed = await save('MARCO rossi', 'new@x.test');
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({
      id: first.json().id,
      createdAt: first.json().createdAt,
      name: 'MARCO rossi',
      email: 'new@x.test',
      created: false,
      previousEmail: 'marco@x.test',
    });
    const stored = await list();
    expect(stored).toMatchObject({ total: 1, items: [{ id: first.json().id, email: 'new@x.test' }] });
    expect(JSON.stringify(stored)).not.toMatch(/nameKey|userId/);
  });

  it('§5.4 an invisible joiner does not make another name', async () => {
    await save('Marco', 'marco@x.test');
    expect((await save('Mar\u200dco', 'new@x.test')).json()).toMatchObject({ created: false, previousEmail: 'marco@x.test' });
    expect((await list()).total).toBe(1);
  });

  it('§5.4 an address can have several names', async () => {
    await save('Marco Rossi', 'marco@x.test');
    expect((await save('mrossi', 'marco@x.test')).statusCode).toBe(201);
    expect((await list()).total).toBe(2);
  });

  it('§5.4 finds by part of a name or address, as plain text and not as a pattern', async () => {
    await save('Zoë Bianchi', 'zoe@y.test');
    await save('Marco Rossi', 'm.rossi@x.test');
    await save('Anna (work)', 'anna+work@x.test');
    expect(await names('ROSSI')).toEqual(['Marco Rossi']);
    // The same letter, written as e + a combining mark.
    expect(await names('zoe\u0308')).toEqual(['Zoë Bianchi']);
    expect(await names('@X.test')).toEqual(['Anna (work)', 'Marco Rossi']);
    expect(await names('(work)')).toEqual(['Anna (work)']);
    expect(await names('a+w')).toEqual(['Anna (work)']);
    expect(await names('.*')).toEqual([]);
    expect(await names('(')).toEqual(['Anna (work)']);
  });

  it('§5.4 limits the list and still counts every match', async () => {
    for (const n of ['c', 'a', 'b']) await save(n, `${n}@x.test`);
    const res = await list({ limit: '2' });
    expect(res.items.map((i) => i.name)).toEqual(['a', 'b']);
    expect(res.total).toBe(3);
    for (const limit of ['0', '201', 'x']) {
      expect((await app.inject({ url: '/contacts', headers: ann.headers, query: { limit } })).statusCode).toBe(400);
    }
  });

  it.each([
    ['no name', '   ', 'a@x.test'],
    ['a long name', 'x'.repeat(101), 'a@x.test'],
    ['a line break', 'Marco\nBcc: eve@x.test', 'a@x.test'],
    ['a line break at the end', 'Marco\n', 'a@x.test'],
    ['an invisible character', 'Mar\u200bco', 'a@x.test'],
    ['a soft hyphen', 'Mar\u00adco', 'a@x.test'],
    ['an invisible tag character', 'Marco\u{e0041}', 'a@x.test'],
    ['nothing visible', '\u200d', 'a@x.test'],
    ['reversed text', 'Marco \u202egnp', 'a@x.test'],
    ['a display name in the address', 'Marco', 'Marco <a@x.test>'],
    ['two addresses', 'Marco', 'a@x.test,b@x.test'],
    ['no address', 'Marco', undefined],
  ])('§5.4 refuses %s', async (_what, name, email) => {
    const res = await save(name, email);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_failed');
    expect(await c.contacts.countDocuments()).toBe(0);
  });

  it('§5.4 refuses fields it does not know', async () => {
    expect((await save('Marco', 'a@x.test', ann, { approved: true })).statusCode).toBe(400);
  });

  it('§1.5 keeps users apart', async () => {
    const mine = (await save('Marco', 'ann-knows@x.test')).json();
    expect((await save('Marco', 'bob-knows@x.test', bob)).json()).toMatchObject({ created: true, previousEmail: null });
    expect((await list({}, bob)).items.map((i) => i.email)).toEqual(['bob-knows@x.test']);

    const remove = (who: typeof ann) => app.inject({ method: 'DELETE', url: `/contacts/${mine.id}`, headers: who.headers });
    expect((await remove(bob)).statusCode).toBe(404);
    expect((await list()).total).toBe(1);
    expect((await remove(ann)).statusCode).toBe(204);
    expect((await remove(ann)).statusCode).toBe(404);
  });

  it('§5.4 the same new name saved several times at once is one contact', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => save('Marco', `m${i}@x.test`)));
    expect(all.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(all.map((r) => r.json().id)).size).toBe(1);
    expect((await list()).total).toBe(1);
  });

  it('§5.4 when full refuses a new name, but changes one that is there; other users are not affected', async () => {
    const now = new Date();
    await c.contacts.insertMany(
      Array.from({ length: MAX_CONTACTS }, (_, i) => ({
        _id: new ObjectId(), userId: ann.userId, nameKey: `n${i}`, name: `n${i}`, email: `n${i}@x.test`, createdAt: now, updatedAt: now,
      })),
    );
    const refused = await save('one more', 'more@x.test');
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('contact_limit');
    expect((await save('N7', 'changed@x.test')).json()).toMatchObject({ created: false, previousEmail: 'n7@x.test' });
    expect((await save('one more', 'more@x.test', bob)).statusCode).toBe(201);
  });
});
