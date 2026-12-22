import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { webRoutes } from '../src/routes/web.js';

/** The built web app (SPEC §1.7). A stand-in folder, so the test needs no front-end build. */
describe('web routes', () => {
  it('serves the app with a locked-down policy and sends / there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcpost-web-'));
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>MCPost</title>');
    const app = Fastify();
    try {
      await app.register(webRoutes, { root });
      const page = await app.inject('/app/');
      expect(page.statusCode).toBe(200);
      expect(page.headers['content-security-policy']).toContain("default-src 'self'");
      expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(page.headers['x-content-type-options']).toBe('nosniff');
      expect((await app.inject('/')).headers.location).toBe('/app/');
      // Only under /app/: nothing from the folder is served at the root, where the API lives.
      expect((await app.inject('/index.html')).statusCode).toBe(404);
      expect((await app.inject('/nope')).statusCode).toBe(404);
      expect((await app.inject('/app/../package.json')).statusCode).toBe(404);
    } finally {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('adds no routes when the app is not built', async () => {
    const app = Fastify();
    await app.register(webRoutes, { root: join(tmpdir(), 'mcpost-no-such-build') });
    expect((await app.inject('/app/')).statusCode).toBe(404);
    await app.close();
  });
});
