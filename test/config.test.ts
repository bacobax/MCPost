import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { databaseNameFromUri, describeMongoUri } from '../src/lib/mongo-uri.js';
import { testConfig } from './helpers.js';

const ADMIN_TOKEN = 'x'.repeat(40);
const JWT_SECRET = 'j'.repeat(40);

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig({ ADMIN_TOKEN, JWT_SECRET });
    expect(c.mongodbUri).toBe('mongodb://127.0.0.1:27017/mcpost');
    expect(c.rateLimit).toEqual({ authMax: 10, adminMax: 30, window: '1 minute' });
    expect(c.trustProxy).toBe(false);
    expect(c.auth).toEqual({
      jwtSecret: JWT_SECRET,
      accessTokenTtlSeconds: 900,
      refreshTokenTtlDays: 30,
      argon2: { memoryCost: 19_456, timeCost: 2 },
    });
  });

  it('rejects a short admin token without echoing it', () => {
    expect(() => loadConfig({ ADMIN_TOKEN: 'short-secret', JWT_SECRET })).toThrow(/ADMIN_TOKEN must be at least 32/);
    try {
      loadConfig({ ADMIN_TOKEN: 'short-secret', JWT_SECRET });
    } catch (err) {
      expect((err as Error).message).not.toContain('short-secret');
    }
  });

  it('rejects a MongoDB URI without a database name, without echoing it', () => {
    const uri = 'mongodb+srv://user:hunter2@cluster0.example.net/?retryWrites=true';
    expect(() => loadConfig({ ADMIN_TOKEN, JWT_SECRET, MONGODB_URI: uri })).toThrow(/must include a database name/);
    try {
      loadConfig({ ADMIN_TOKEN, JWT_SECRET, MONGODB_URI: uri });
    } catch (err) {
      expect((err as Error).message).not.toContain('hunter2');
    }
  });
});

it('requires JWT_SECRET', () => {
  expect(() => loadConfig({ ADMIN_TOKEN })).toThrow(/JWT_SECRET/);
  expect(() => loadConfig({ ADMIN_TOKEN, JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET must be at least 32/);
});

describe('mongo-uri helpers', () => {
  it.each([
    ['mongodb://127.0.0.1:27017/mcpost', 'mcpost'],
    ['mongodb://127.0.0.1:27017/mcpost?appName=x', 'mcpost'],
    ['mongodb+srv://u:p@cluster0.example.net/prod?retryWrites=true', 'prod'],
    ['mongodb://127.0.0.1:27017/', undefined],
    ['mongodb://127.0.0.1:27017', undefined],
    ['mongodb+srv://u:p@cluster0.example.net/?retryWrites=true', undefined],
  ])('databaseNameFromUri(%s) = %s', (uri, expected) => {
    expect(databaseNameFromUri(uri)).toBe(expected);
  });

  it('describeMongoUri drops credentials and options', () => {
    expect(describeMongoUri('mongodb+srv://user:p%40ss@cluster0.example.net/prod?retryWrites=true')).toBe(
      'mongodb+srv://cluster0.example.net/prod',
    );
  });
});

describe('startup with an unreachable database', () => {
  it('fails fast with a clean message that hides credentials', async () => {
    const config = testConfig({
      mongodbUri: 'mongodb://admin:hunter2@127.0.0.1:1/mcpost',
      mongodbTimeoutMs: 300,
    });
    const started = Date.now();
    await expect(buildApp(config, { logger: false })).rejects.toThrow(
      /Could not connect to MongoDB at mongodb:\/\/127\.0\.0\.1:1\/mcpost/,
    );
    expect(Date.now() - started).toBeLessThan(5000);
    await buildApp(config, { logger: false }).catch((err: Error) => {
      expect(err.message).not.toContain('hunter2');
    });
  });
});
