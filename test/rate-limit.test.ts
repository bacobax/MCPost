import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { buildTestApp, closeTestApp } from './helpers.js';

/*
 * Rate limiting — SPEC §9. The admin guard is replaced with one that always rejects (401),
 * to prove the limit runs BEFORE the guard: wrong-token guesses must be throttled too.
 */
vi.mock('../src/auth/guards.js', () => ({
  requireAdminToken: async (_request: unknown, reply: FastifyReply) => {
    await reply.code(401).send({ error: 'unauthorized', message: 'test guard', requestId: 'x' });
  },
  requireSession: async () => {},
  requireApiToken: async () => {},
  requireUploadSecret: async (_request: unknown, reply: FastifyReply) => {
    await reply.code(401).send({ error: 'unauthorized', message: 'test guard', requestId: 'x' });
  },
}));

const LIMIT = 3;

describe('rate limits', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp({ rateLimit: { adminMax: LIMIT, authMax: LIMIT, mailMax: 1000, window: '1 minute' } });
    await app.ready();
  });
  afterAll(() => closeTestApp(app));

  it('/admin: failed guesses are counted, then 429 in the shared error format', async () => {
    for (let i = 0; i < LIMIT; i++) {
      const res = await app.inject({ method: 'POST', url: '/admin/invites' });
      expect(res.statusCode).toBe(401);
    }
    const res = await app.inject({ method: 'POST', url: '/admin/invites' });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect(res.json()).toMatchObject({
      error: 'rate_limited',
      retryAfter: expect.any(String),
      requestId: expect.any(String),
    });
  });

  it('/auth: limited separately from /admin', async () => {
    for (let i = 0; i < LIMIT; i++) {
      const res = await app.inject({ method: 'POST', url: '/auth/login' });
      expect(res.statusCode).not.toBe(429); // 400: no body
    }
    const res = await app.inject({ method: 'POST', url: '/auth/login' });
    expect(res.statusCode).toBe(429);
  });

  it('the limit is shared across all routes of a group, not per route', async () => {
    const fresh = await buildTestApp({ rateLimit: { adminMax: LIMIT, authMax: LIMIT, mailMax: 1000, window: '1 minute' } });
    const adminRoutes = [
      ['POST', '/admin/invites'],
      ['GET', '/admin/users'],
      ['PATCH', '/admin/users/x'],
    ] as const;
    for (const [method, url] of adminRoutes) {
      expect((await fresh.inject({ method, url })).statusCode).toBe(401);
    }
    expect((await fresh.inject({ method: 'DELETE', url: '/admin/invites/y' })).statusCode).toBe(429);

    for (const url of ['/auth/login', '/auth/register', '/auth/login']) {
      expect((await fresh.inject({ method: 'POST', url })).statusCode).not.toBe(429);
    }
    expect((await fresh.inject({ method: 'POST', url: '/auth/register' })).statusCode).toBe(429);
    await closeTestApp(fresh);
  });

  it('/uploads: guesses at a link are counted before the guard', async () => {
    const fresh = await buildTestApp({ rateLimit: { adminMax: LIMIT, authMax: LIMIT, mailMax: LIMIT, window: '1 minute' } });
    for (let i = 0; i < LIMIT; i++) {
      expect((await fresh.inject({ method: 'POST', url: '/uploads' })).statusCode).toBe(401);
    }
    expect((await fresh.inject({ method: 'POST', url: '/uploads' })).statusCode).toBe(429);
    await closeTestApp(fresh);
  });

  it('mail routes are not rate-limited', async () => {
    for (let i = 0; i < LIMIT * 3; i++) {
      const res = await app.inject({ method: 'GET', url: '/mailboxes' });
      expect(res.statusCode).not.toBe(429); // 401 here: the guard is mocked, so there is no user
    }
  });

  it('/health is not rate-limited', async () => {
    for (let i = 0; i < LIMIT * 3; i++) {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
    }
  });
});
