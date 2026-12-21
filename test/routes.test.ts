import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { STUB_ROUTES } from './fixtures.js';
import { buildTestApp, closeTestApp } from './helpers.js';

describe('stub routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
  });
  afterAll(() => closeTestApp(app));

  it.each(STUB_ROUTES)('%s %s → 501 (%s)', async (method, url, spec) => {
    const res = await app.inject({ method: method as 'GET', url });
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
