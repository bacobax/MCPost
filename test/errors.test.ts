import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../src/lib/errors.js';
import { buildTestApp, closeTestApp } from './helpers.js';

/** Shared error format — SPEC §9.1: { error, message, requestId, ...details }. */
describe('shared error format', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
    // Test-only routes, added before the app is ready.
    const typed = app.withTypeProvider<ZodTypeProvider>();
    typed.post(
      '/__test/validate',
      { schema: { body: z.object({ count: z.number().int() }) } },
      async (request) => ({ count: request.body.count }),
    );
    typed.get('/__test/boom', async () => {
      throw new Error('secret internal detail');
    });
    typed.get('/__test/app-error', async () => {
      throw new AppError(409, 'conflict', 'Already exists', { field: 'username' });
    });
    await app.ready();
  });
  afterAll(() => closeTestApp(app));

  it('unknown route → 404 not_found', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope?token=abc' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: 'not_found',
      message: 'Route GET /nope not found', // query string not echoed
      requestId: expect.any(String),
    });
  });

  it('invalid body → 400 validation_failed with issues', async () => {
    const res = await app.inject({ method: 'POST', url: '/__test/validate', payload: { count: 'many' } });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toMatchObject({ error: 'validation_failed', requestId: expect.any(String) });
    expect(body.issues).toEqual([expect.objectContaining({ path: '/count' })]);
  });

  it('valid body passes validation', async () => {
    const res = await app.inject({ method: 'POST', url: '/__test/validate', payload: { count: 3 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ count: 3 });
  });

  it('malformed JSON → 400 bad_request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/__test/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'bad_request', requestId: expect.any(String) });
  });

  it('unexpected error → 500 internal_error without internal details', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: 'internal_error',
      message: 'Internal server error',
      requestId: expect.any(String),
    });
    expect(res.body).not.toContain('secret internal detail');
  });

  it('AppError → its status, code, message and details', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/app-error' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: 'conflict',
      message: 'Already exists',
      field: 'username',
      requestId: expect.any(String),
    });
  });
});
