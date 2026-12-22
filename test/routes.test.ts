import { describe, expect, it } from 'vitest';
import { buildTestApp, closeTestApp } from './helpers.js';

describe('ADMIN_ROUTES_ENABLED=false', () => {
  it('does not register /admin/* at all', async () => {
    const app = await buildTestApp({ adminRoutesEnabled: false });
    const res = await app.inject({ method: 'POST', url: '/admin/invites' });
    expect(res.statusCode).toBe(404);
    await closeTestApp(app);
  });
});
