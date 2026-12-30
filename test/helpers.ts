import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { buildApp, type BuildAppOptions } from '../src/app.js';
import type { Scope, SendTo } from '../src/auth/scopes.js';
import { collections } from '../src/db/collections.js';
import { createApiToken } from '../src/repositories/api-tokens.js';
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
    publicUrl: 'https://mcpost.test',
    adminToken: 'test-admin-token-0123456789abcdef0123456789',
    adminRoutesEnabled: true,
    mongodbUri: testMongoUri(),
    mongodbTimeoutMs: 2000,
    // Off unless a suite turns it on with a fake `watchSource`: tests never contact a provider.
    watcher: { enabled: false, pollSeconds: 3600, retryMs: 10 },
    // High limits so table-driven suites never hit them; rate-limit tests override these.
    rateLimit: { authMax: 1000, adminMax: 1000, mailMax: 1000, window: '1 minute' },
    tokenSendsPerDay: 1000,
    auth: {
      jwtSecret: 'test-jwt-secret-0123456789abcdef0123456789',
      accessTokenTtlSeconds: 900,
      refreshTokenTtlDays: 30,
      // Cheapest settings the library allows, so tests that hash passwords stay fast.
      argon2: { memoryCost: 8, timeCost: 1 },
    },
    credentialsKey: Buffer.alloc(32, 7),
    ...overrides,
  };
}

export async function buildTestApp(
  overrides: Partial<AppConfig> = {},
  options: Omit<BuildAppOptions, 'logger'> = {},
): Promise<FastifyInstance> {
  return buildApp(testConfig(overrides), { logger: false, webRoot: '', ...options });
}

/**
 * A user written straight into the database, with no password hashing, so suites that only need
 * someone to own an API token or a mailbox stay fast.
 */
export async function seedUser(app: FastifyInstance, username: string, disabled = false): Promise<ObjectId> {
  const _id = new ObjectId();
  await collections(app.mongo.db).users.insertOne({
    _id,
    username,
    passwordHash: '$argon2id$v=19$m=8,t=1,p=1$fake$fake',
    disabled,
    createdAt: new Date(),
  });
  return _id;
}

/** An API token for a user. Returns the value to send and the token's id. */
export async function seedApiToken(
  app: FastifyInstance,
  userId: ObjectId,
  scopes: readonly Scope[],
  opts: { name?: string; expiresAt?: Date | null; sendTo?: SendTo } = {},
): Promise<{ token: string; id: ObjectId }> {
  const { view, token } = await createApiToken(app.mongo.db, userId, {
    name: opts.name ?? 'test',
    scopes,
    sendTo: opts.sendTo ?? 'none',
    expiresAt: opts.expiresAt ?? null,
  });
  return { token, id: new ObjectId(view.id) };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** A user who has really registered and logged in, for what only a session may do (/me/*). */
export async function loginUser(app: FastifyInstance, username: string): Promise<{ userId: ObjectId; session: { authorization: string } }> {
  const post = async (url: string, payload: object, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: 'POST', url, payload, headers });
    if (res.statusCode >= 300) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
    return res.json();
  };
  const invite = await post('/admin/invites', {}, bearer(app.config.adminToken));
  const login = { username, password: 'correct horse battery' };
  const user = await post('/auth/register', { ...login, inviteCode: invite.code });
  const session = await post('/auth/login', login);
  return { userId: new ObjectId(user.id as string), session: bearer(session.accessToken) };
}

/** Drops the app's test database, then closes the app. */
export async function closeTestApp(app: FastifyInstance): Promise<void> {
  await app.mongo.db.dropDatabase().catch(() => {});
  await app.close();
}
