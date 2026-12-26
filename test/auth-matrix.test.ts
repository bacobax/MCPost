import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SCOPES, type Scope } from '../src/auth/scopes.js';
import { AppError } from '../src/lib/errors.js';
import { sha256Hex } from '../src/lib/tokens.js';
import { ROUTES, type Guard } from './fixtures.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser, testConfig } from './helpers.js';

/*
 * Every route the server registers, against every kind of credential, with the REAL guards
 * (guards.test.ts only checks the wiring, with fake ones). SPEC §1.
 */

const ADMIN_TOKEN = testConfig().adminToken;
const HEX = '0123456789abcdef01234567';

/** "/drafts/0123…" and "/threads/thr1" → the registered pattern "/drafts/:id". */
const pattern = (url: string) => url
  .replaceAll(HEX, ':id')
  .replace('/thr1', '/:id')
  .replace(/\/attachments\/:id$/, '/attachments/:attachmentId')
  .replace(/\/attachments\/0$/, '/attachments/:index')
  .replace(/\/messages\/42(?=$|\/(?:conversation|reply|forward|attachments\/:index)$)/, '/messages/:uid');

/** The one scope each mail route needs. null = /mcp, which checks scopes per tool (§8). */
/** A list = every one of them is needed. */
const NEEDS: Record<string, Scope | Scope[] | null> = {
  'GET /mailboxes': 'mail:read',
  'POST /mailboxes': 'mailboxes:write',
  'DELETE /mailboxes/:id': 'mailboxes:write',
  'GET /messages': 'mail:read',
  'GET /mailboxes/:id/messages': 'mail:read',
  'GET /mailboxes/:id/messages/latest': 'mail:read',
  'GET /mailboxes/:id/messages/:uid': 'mail:read',
  'GET /mailboxes/:id/messages/:uid/conversation': 'mail:read',
  'GET /mailboxes/:id/folders': 'mail:read',
  'POST /messages/search': 'mail:read',
  'POST /messages/batch': 'mail:read',
  'POST /messages/organize': 'mail:organize',
  'POST /mailboxes/:id/drafts': 'drafts:write',
  'GET /drafts': 'drafts:write',
  'GET /drafts/:id': 'drafts:write',
  'PATCH /drafts/:id': 'drafts:write',
  'DELETE /drafts/:id': 'drafts:write',
  'POST /drafts/:id/send-request': 'drafts:write',
  // Also needs the token's sendTo: every token here has it, and token-sending.test.ts covers the rest.
  'POST /drafts/:id/send': 'drafts:write',
  'DELETE /drafts/:id/send-request': 'drafts:write',
  'POST /mailboxes/:id/messages/:uid/reply': ['drafts:write', 'mail:read'],
  'POST /mailboxes/:id/messages/:uid/forward': ['drafts:write', 'mail:read'],
  'GET /mailboxes/:id/messages/:uid/attachments/:index': 'mail:read',
  'POST /drafts/:id/attachments': 'drafts:write',
  'POST /drafts/:id/attachments/from-message': ['drafts:write', 'mail:read'],
  'GET /drafts/:id/attachments/:attachmentId': 'drafts:write',
  'DELETE /drafts/:id/attachments/:attachmentId': 'drafts:write',
  'GET /contacts': 'contacts:read',
  'PUT /contacts': 'contacts:write',
  'DELETE /contacts/:id': 'contacts:write',
  'GET /threads': 'threads:read',
  'POST /threads': 'threads:write',
  'GET /threads/:id': 'threads:read',
  'PATCH /threads/:id': 'threads:write',
  'DELETE /threads/:id': 'threads:write',
  'POST /mcp': null,
  'GET /mcp': null,
  'DELETE /mcp': null,
};

/** Parses `printRoutes`, the server's own list of what it serves: "METHOD /path". */
function registeredRoutes(app: FastifyInstance): string[] {
  const out: string[] = [];
  const path: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (!m) continue;
    const depth = m[1]!.length / 4;
    path.length = depth;
    path[depth] = m[2]!;
    for (const method of m[3]?.split(', ') ?? []) out.push(`${method} ${path.join('')}`);
  }
  return out;
}

describe('auth matrix', () => {
  let app: FastifyInstance;
  let creds: Record<string, string>;
  const byScope = {} as Record<Scope, string>;
  let noScopes: string;

  beforeAll(async () => {
    const never = async (): Promise<never> => {
      throw new AppError(500, 'internal_error', 'no provider may be contacted');
    };
    app = await buildTestApp({}, { mailVerifier: never });
    await app.ready();

    const post = (url: string, payload: object, token?: string) =>
      app.inject({ method: 'POST', url, payload, ...(token ? { headers: bearer(token) } : {}) });
    const invite = (await post('/admin/invites', {}, ADMIN_TOKEN)).json();
    const login = { username: 'matrix', password: 'correct horse battery' };
    expect((await post('/auth/register', { ...login, inviteCode: invite.code })).statusCode).toBe(201);
    const session = (await post('/auth/login', login)).json();

    const userId = await seedUser(app, 'owner');
    const full = await seedApiToken(app, userId, SCOPES, { sendTo: 'anyone' });
    const revoked = await seedApiToken(app, userId, SCOPES);
    await app.mongo.db.collection('apiTokens').updateOne({ _id: revoked.id }, { $set: { revokedAt: new Date() } });
    const expired = await seedApiToken(app, userId, SCOPES, { expiresAt: new Date(Date.now() - 1000) });
    const disabled = await seedApiToken(app, await seedUser(app, 'gone', true), SCOPES);
    for (const scope of SCOPES) byScope[scope] = (await seedApiToken(app, userId, [scope], { sendTo: 'anyone' })).token;
    noScopes = (await seedApiToken(app, userId, [])).token;

    // A live upload link. No call here sends a body, so none uses it up.
    const uploadSecret = `upl_${'b'.repeat(43)}`;
    await app.mongo.db.collection('uploadGrants').insertOne({
      userId, tokenId: full.id, draftId: new ObjectId(), filename: 'a.pdf', contentType: 'application/pdf',
      secretHash: sha256Hex(uploadSecret), createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000),
    });

    creds = {
      upload: uploadSecret,
      admin: ADMIN_TOKEN,
      session: session.accessToken,
      refresh: session.refreshToken,
      apiToken: full.token,
      revoked: revoked.token,
      expired: expired.token,
      disabledUser: disabled.token,
      unknownApiToken: `mcp_${'a'.repeat(43)}`,
      garbage: 'garbage',
    };
  });
  afterAll(() => closeTestApp(app));

  const call = (method: string, url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: method as 'GET', url, headers });

  it('the server registers exactly the routes in the fixtures (plus /health, HEAD and /me/)', () => {
    const served = registeredRoutes(app)
      .filter((r) => r !== 'GET /health' && !r.startsWith('HEAD '))
      .map((r) => r.replace(/ \/me\/$/, ' /me'));
    const specified = ROUTES.map(([method, url]) => `${method} ${pattern(url)}`);
    expect([...new Set(served)].sort()).toEqual([...specified].sort());
    // Every HEAD route has a GET twin, so it is covered by the GET row (and called below).
    for (const r of registeredRoutes(app).filter((r) => r.startsWith('HEAD '))) {
      expect(registeredRoutes(app)).toContain(r.replace('HEAD', 'GET'));
    }
  });

  const protectedRoutes = ROUTES.filter((r) => r[3] !== 'public');
  const own: Record<Exclude<Guard, 'public'>, string> = { admin: 'admin', session: 'session', apiToken: 'apiToken', upload: 'upload' };

  it.each(protectedRoutes)('%s %s is open to its own credential only', async (method, url, _spec, guard) => {
    const tier = guard as keyof typeof own;
    const targets: Array<[string, string]> = [[method, url]];
    if (method === 'GET') targets.push(['HEAD', url]);
    if (url === '/me') targets.push(['GET', '/me/']);

    for (const [m, u] of targets) {
      // Without the right credential in the right place: refused.
      const refusedHeaders: Array<[string, Record<string, string>]> = [
        ['nothing', {}],
        ['empty bearer', { authorization: 'Bearer ' }],
        ['basic', { authorization: 'Basic YWRtaW46YWRtaW4=' }],
        ['right value without the Bearer scheme', { authorization: creds[own[tier]]! }],
        ['two values', { authorization: `Bearer ${creds[own[tier]]} extra` }],
        ['right value in a cookie', { cookie: `token=${creds[own[tier]]}` }],
      ];
      for (const [name, headers] of refusedHeaders) {
        expect((await call(m, u, headers)).statusCode, `${m} ${u} with ${name}`).toBe(401);
      }
      for (const q of ['token', 'access_token']) {
        expect((await call(m, `${u}?${q}=${creds[own[tier]]}`)).statusCode, `${m} ${u} ?${q}=`).toBe(401);
      }

      for (const [name, value] of Object.entries(creds)) {
        const { statusCode } = await call(m, u, bearer(value));
        const label = `${m} ${u} with ${name}`;
        if (name === own[tier]) {
          // Past the guard: whatever the handler says (200, 400, 404, 405) but never an auth refusal.
          expect([401, 403, 429], label).not.toContain(statusCode);
          expect(statusCode, label).toBeLessThan(500);
        } else {
          // The admin token on a user route is 403 (§1.1); everything else is 401.
          expect(statusCode, label).toBe(name === 'admin' && tier !== 'admin' ? 403 : 401);
        }
      }
    }
  });

  it.each(ROUTES.filter((r) => r[3] === 'apiToken'))('%s %s opens for its one scope and no other', async (method, url) => {
    const key = `${method} ${pattern(url)}`;
    expect(Object.keys(NEEDS), 'a new mail route needs a scope decision').toContain(key);
    const needed = NEEDS[key]!;
    const all = needed === null ? [] : [needed].flat();
    for (const scope of SCOPES) {
      const res = await call(method, url, bearer(byScope[scope]));
      // One scope is enough only where one is needed.
      if (needed === null || (all.length === 1 && scope === all[0])) {
        expect([401, 403], `${key} with only ${scope}`).not.toContain(res.statusCode);
      } else {
        expect(res.statusCode, `${key} with only ${scope}`).toBe(403);
        expect(res.json()).toMatchObject({ error: 'insufficient_scope', scope: all.find((s) => s !== scope) });
      }
    }
    const bare = await call(method, url, bearer(noScopes));
    // /mcp answers its own 400 or 405: a token with no scope still reaches it, and finds no tools.
    expect(needed === null ? [400, 405] : [403], key).toContain(bare.statusCode);
  });

  it('path variations never get past a guard', async () => {
    for (const url of [
      '/%61dmin/users', '/admin%2Fusers', '//admin/users', '/admin//users', '/ADMIN/users', '/admin/users/',
      '/admin/./users', '/auth/../admin/users', '/%6De', '/me;x', '/%6Dailboxes', '/mailboxes/', '//drafts',
    ]) {
      const res = await call('GET', url);
      expect([401, 404], url).toContain(res.statusCode);
    }
  });
});

describe('auth protections around the guards', () => {
  it('a forged X-Forwarded-For does not reset the rate limit when TRUST_PROXY is off', async () => {
    const app = await buildTestApp({ rateLimit: { authMax: 3, adminMax: 3, mailMax: 1000, window: '1 minute' } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/auth/login',
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
          payload: { username: 'nobody', password: 'guess guess guess' },
        });
        codes.push(res.statusCode);
      }
      expect(codes).toEqual([401, 401, 401, 429]);
    } finally {
      await closeTestApp(app);
    }
  });

  it('TRUST_PROXY=true trusts one hop: a forged entry does not reset the limit, real clients count apart', async () => {
    const app = await buildTestApp({ trustProxy: true, rateLimit: { authMax: 3, adminMax: 3, mailMax: 1000, window: '1 minute' } });
    const guess = async (forwardedFor: string) =>
      (
        await app.inject({ method: 'GET', url: '/admin/users', headers: { ...bearer('wrong'), 'x-forwarded-for': forwardedFor } })
      ).statusCode;
    try {
      // A proxy that appends: the client's made-up entry first, then the address the proxy saw.
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push(await guess(`10.0.0.${i}, 198.51.100.7`));
      expect(codes).toEqual([401, 401, 401, 429]);
      // Another real client has its own count.
      expect(await guess('198.51.100.8')).toBe(401);
    } finally {
      await closeTestApp(app);
    }
  });

  it('ADMIN_ROUTES_ENABLED=false removes /admin altogether, even for the right token', async () => {
    const app = await buildTestApp({ adminRoutesEnabled: false });
    try {
      for (const [method, url] of ROUTES.filter((r) => r[3] === 'admin')) {
        const res = await app.inject({ method: method as 'GET', url, headers: bearer(ADMIN_TOKEN) });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
      }
    } finally {
      await closeTestApp(app);
    }
  });
});
