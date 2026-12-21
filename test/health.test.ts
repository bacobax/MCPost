import { describe, expect, it } from 'vitest';
import { buildTestApp, closeTestApp } from './helpers.js';

describe('GET /health', () => {
  it('200 with db up when MongoDB answers', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'up' });
    await closeTestApp(app);
  });

  it('503 with db down when MongoDB stops answering', async () => {
    const app = await buildTestApp();
    await app.mongo.db.dropDatabase();
    await app.mongo.client.close(); // simulate the database going away after startup
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', db: 'down' });
    await app.close();
  });
});
