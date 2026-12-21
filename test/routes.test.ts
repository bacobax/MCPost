import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { STUB_ROUTES } from './fixtures.js';
import { SCOPES } from '../src/auth/scopes.js';
import { bearer, buildTestApp, closeTestApp, seedApiToken, seedUser } from './helpers.js';

describe('stub routes', () => {
  let app: FastifyInstance;
  /** Every scope: the guards must pass, so what is left is the 501 itself. */
  let headers: Record<string, string>;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
    headers = bearer((await seedApiToken(app, await seedUser(app, 'stubs'), SCOPES)).token);
  });
  afterAll(() => closeTestApp(app));

  it.each(STUB_ROUTES)('%s %s → 501 (%s)', async (method, url, spec) => {
    const res = await app.inject({ method: method as 'GET', url, headers });
    expect(res.statusCode).toBe(501);
    expect(res.json()).toMatchObject({ error: 'not_implemented', message: 'Not implemented yet', spec });
  });

});

describe('ADMIN_ROUTES_ENABLED=false', () => {
  it('does not register /admin/* at all', async () => {
    const app = await buildTestApp({ adminRoutesEnabled: false });
    const res = await app.inject({ method: 'POST', url: '/admin/invites' });
    expect(res.statusCode).toBe(404);
    await closeTestApp(app);
  });
});
