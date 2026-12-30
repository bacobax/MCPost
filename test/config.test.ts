import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { databaseNameFromUri, describeMongoUri } from '../src/lib/mongo-uri.js';
import { testConfig } from './helpers.js';

const ADMIN_TOKEN = 'x'.repeat(40);
const JWT_SECRET = 'j'.repeat(40);
const CREDENTIALS_KEY = Buffer.alloc(32, 9).toString('base64');
const REQUIRED = { ADMIN_TOKEN, JWT_SECRET, CREDENTIALS_KEY };

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig({ ...REQUIRED });
    expect(c.mongodbUri).toBe('mongodb://127.0.0.1:27017/mcpost');
    expect(c.rateLimit).toEqual({ authMax: 10, adminMax: 30, mailMax: 60, window: '1 minute' });
    expect(c.tokenSendsPerDay).toBe(20);
    expect(c.trustProxy).toBe(false);
    expect(c.credentialsKey).toEqual(Buffer.alloc(32, 9));
    expect(c.auth).toEqual({
      jwtSecret: JWT_SECRET,
      accessTokenTtlSeconds: 900,
      refreshTokenTtlDays: 30,
      argon2: { memoryCost: 19_456, timeCost: 2 },
    });
  });

  it('finds its public address, for connecting apps (SPEC §1.8)', () => {
    const url = (env: Record<string, string>) => loadConfig({ ...REQUIRED, ...env }).publicUrl;
    const production = { NODE_ENV: 'production' };
    expect(url({ PORT: '4000' })).toBe('http://localhost:4000');
    expect(url(production)).toBeNull();
    expect(url({ ...production, PUBLIC_URL: 'https://mail.example.com/' })).toBe('https://mail.example.com');
    const vercel = { ...production, VERCEL_PROJECT_PRODUCTION_URL: 'mcpost.vercel.app' };
    expect(url({ ...vercel, VERCEL_ENV: 'production' })).toBe('https://mcpost.vercel.app');
    expect(url({ ...vercel, VERCEL_ENV: 'preview' })).toBeNull();
    expect(url({ ...vercel, VERCEL_ENV: 'production', PUBLIC_URL: 'https://mail.example.com' })).toBe('https://mail.example.com');
    for (const bad of ['http://mail.example.com', 'https://mail.example.com/app', 'mail.example.com', 'https://u:p@mail.example.com']) {
      expect(() => url({ PUBLIC_URL: bad }), bad).toThrow(/PUBLIC_URL/);
    }
  });

  it('rejects a short admin token without echoing it', () => {
    expect(() => loadConfig({ ...REQUIRED, ADMIN_TOKEN: 'short-secret' })).toThrow(/ADMIN_TOKEN must be at least 32/);
    try {
      loadConfig({ ...REQUIRED, ADMIN_TOKEN: 'short-secret' });
    } catch (err) {
      expect((err as Error).message).not.toContain('short-secret');
    }
  });

  it('rejects a MongoDB URI without a database name, without echoing it', () => {
    const uri = 'mongodb+srv://user:hunter2@cluster0.example.net/?retryWrites=true';
    expect(() => loadConfig({ ...REQUIRED, MONGODB_URI: uri })).toThrow(/must include a database name/);
    try {
      loadConfig({ ...REQUIRED, MONGODB_URI: uri });
    } catch (err) {
      expect((err as Error).message).not.toContain('hunter2');
    }
  });
});

it('requires JWT_SECRET', () => {
  expect(() => loadConfig({ ADMIN_TOKEN, CREDENTIALS_KEY })).toThrow(/JWT_SECRET/);
  expect(() => loadConfig({ ...REQUIRED, JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET must be at least 32/);
});

describe('CREDENTIALS_KEY', () => {
  it('is required', () => {
    expect(() => loadConfig({ ADMIN_TOKEN, JWT_SECRET })).toThrow(/CREDENTIALS_KEY/);
  });

  it.each([
    ['too short', Buffer.alloc(16, 1).toString('base64')],
    ['too long', Buffer.alloc(33, 1).toString('base64')],
    ['not base64', 'this is not base64 !!!'],
    ['empty', ''],
  ])('rejects a key that is %s, without echoing it', (_name, value) => {
    expect(() => loadConfig({ ...REQUIRED, CREDENTIALS_KEY: value })).toThrow(/CREDENTIALS_KEY must be 32 random bytes/);
    try {
      loadConfig({ ...REQUIRED, CREDENTIALS_KEY: value });
    } catch (err) {
      if (value) expect((err as Error).message).not.toContain(value);
    }
  });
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
