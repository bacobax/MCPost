import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ROUTES, testConfig } from './fixtures.js';

describe('scaffold routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp(testConfig, { logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  it('GET /health → 200', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it.each(ROUTES)('%s %s → 501 (%s)', async (method, url, spec) => {
    const res = await app.inject({ method: method as 'GET', url });
    expect(res.statusCode).toBe(501);
    expect(res.json()).toMatchObject({ error: 'not_implemented', spec });
  });

  it('unknown route → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
  });
});

describe('ADMIN_ROUTES_ENABLED=false', () => {
  it('does not register /admin/* at all', async () => {
    const app = await buildApp({ ...testConfig, adminRoutesEnabled: false }, { logger: false });
    const res = await app.inject({ method: 'POST', url: '/admin/invites' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
