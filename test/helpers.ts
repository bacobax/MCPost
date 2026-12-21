import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';

/** A fresh database URI on the throwaway test server: one database per app, so test files can run in parallel. */
export function testMongoUri(): string {
  const base = inject('mongoUri');
  if (new URL(base).port === '27017') {
    throw new Error('Refusing to run tests against port 27017 (the dev database). Check test/global-setup.ts.');
  }
  return `${base.replace(/\/$/, '')}/mcpost_test_${randomUUID().slice(0, 8)}`;
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    env: 'test',
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    trustProxy: false,
    adminToken: 'test-admin-token-0123456789abcdef0123456789',
    adminRoutesEnabled: true,
    mongodbUri: testMongoUri(),
    mongodbTimeoutMs: 2000,
    // High limits so table-driven suites never hit them; rate-limit tests override these.
    rateLimit: { authMax: 1000, adminMax: 1000, window: '1 minute' },
    auth: {
      jwtSecret: 'test-jwt-secret-0123456789abcdef0123456789',
      accessTokenTtlSeconds: 900,
      refreshTokenTtlDays: 30,
      // Cheapest settings the library allows, so tests that hash passwords stay fast.
      argon2: { memoryCost: 8, timeCost: 1 },
    },
    credentialsKey: undefined,
    ...overrides,
  };
}

export async function buildTestApp(overrides: Partial<AppConfig> = {}): Promise<FastifyInstance> {
  return buildApp(testConfig(overrides), { logger: false });
}

/** Drops the app's test database, then closes the app. */
export async function closeTestApp(app: FastifyInstance): Promise<void> {
  await app.mongo.db.dropDatabase().catch(() => {});
  await app.close();
}
