import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ROUTES } from './fixtures.js';
import { buildTestApp, closeTestApp } from './helpers.js';

/*
 * Tier boundaries (SPEC §1): each route group must run exactly the right auth guard.
 * The real guards are swapped for ones that only tag the response, so this checks the wiring
 * (which plugin scope each route lives in), not the guards' logic.
 */
vi.mock('../src/auth/guards.js', () => {
  const tag = (name: string) => async (_request: unknown, reply: FastifyReply) => {
    const prev = reply.getHeader('x-guard');
    reply.header('x-guard', prev ? `${String(prev)},${name}` : name);
  };
  return {
    requireAdminToken: tag('admin'),
    requireSession: tag('session'),
    requireApiToken: tag('apiToken'),
    requireUploadSecret: tag('upload'),
  };
});

describe('auth guard wiring', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
  });
  afterAll(() => closeTestApp(app));

  it.each(ROUTES)('%s %s (%s) → guard: %s', async (method, url, _spec, guard) => {
    const res = await app.inject({ method: method as 'GET', url });
    expect(res.headers['x-guard']).toBe(guard === 'public' ? undefined : guard);
  });

  it('/health has no guard', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-guard']).toBeUndefined();
  });
});
