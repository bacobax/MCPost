import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createInvite } from '../src/repositories/invites.js';
import { buildTestApp, closeTestApp, testConfig } from './helpers.js';

const PASSWORD = 'correct horse battery staple';

/** Cookie mode of /auth (SPEC §1.3): the browser never sees the refresh token. */
describe('auth cookie mode', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const config = testConfig();
    app = await buildTestApp({ rateLimit: { ...config.rateLimit, authMax: 100 } });
    const invite = await createInvite(app.mongo.db, 1);
    await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { inviteCode: invite.code, username: 'ann', password: PASSWORD },
    });
  });
  afterAll(async () => closeTestApp(app));

  const post = (url: string, payload: object, cookie?: string) =>
    app.inject({ method: 'POST', url, payload, ...(cookie ? { headers: { cookie } } : {}) });

  async function login() {
    const res = await post('/auth/login', { username: 'ann', password: PASSWORD, cookie: true });
    expect(res.statusCode).toBe(200);
    const setCookie = String(res.headers['set-cookie']);
    return { res, setCookie, cookie: setCookie.split(';')[0]! };
  }

  it('sets a locked-down cookie and leaves the refresh token out of the body', async () => {
    const { res, setCookie } = await login();
    expect(Object.keys(res.json()).sort()).toEqual(['accessToken', 'expiresIn']);
    expect(setCookie).toMatch(/^mcpost_rt=rt_[A-Za-z0-9_-]{43};/);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/auth', 'Max-Age=2592000']) {
      expect(setCookie).toContain(attribute);
    }
  });

  it('rotates the cookie on refresh, and reusing the old one is theft', async () => {
    const { cookie } = await login();
    const next = await post('/auth/refresh', { cookie: true }, `other=1; ${cookie}`);
    expect(next.statusCode).toBe(200);
    expect(next.json()).not.toHaveProperty('refreshToken');
    const rotated = String(next.headers['set-cookie']).split(';')[0]!;
    expect(rotated).not.toBe(cookie);

    expect((await post('/auth/refresh', { cookie: true }, cookie)).statusCode).toBe(401);
    expect((await post('/auth/refresh', { cookie: true }, rotated)).statusCode).toBe(401);
  });

  it('401 without a cookie, and 400 for a body that names neither', async () => {
    expect((await post('/auth/refresh', { cookie: true })).statusCode).toBe(401);
    expect((await post('/auth/refresh', {})).statusCode).toBe(400);
  });

  it('logout revokes the family and clears the cookie', async () => {
    const { cookie } = await login();
    const out = await post('/auth/logout', { cookie: true }, cookie);
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await post('/auth/refresh', { cookie: true }, cookie)).statusCode).toBe(401);
  });
});
