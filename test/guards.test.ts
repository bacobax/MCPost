import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { buildApp } from '../src/app.js';
import { ROUTES, testConfig } from './fixtures.js';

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
  };
});

describe('auth guard wiring', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp(testConfig, { logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  it.each(ROUTES)('%s %s (%s) → guard: %s', async (method, url, _spec, guard) => {
    const res = await app.inject({ method: method as 'GET', url });
    expect(res.headers['x-guard']).toBe(guard === 'public' ? undefined : guard);
  });

  it('/health has no guard', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-guard']).toBeUndefined();
  });
});
