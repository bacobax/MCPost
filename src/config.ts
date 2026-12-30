import { z } from 'zod';
import { databaseNameFromUri } from './lib/mongo-uri.js';

/**
 * Environment configuration, validated once at startup.
 * Secrets come only from the environment (or a git-ignored .env in development).
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  /**
   * true when behind the host's reverse proxy, so client IPs (rate limiting) come from X-Forwarded-For.
   * Only that one proxy is trusted: the address it added last. Leave false when nothing is in front.
   */
  TRUST_PROXY: z.stringbool().default(false),

  /**
   * Where people and apps reach this server, e.g. https://mail.example.com: no path. Connecting apps with
   * OAuth (SPEC §1.8) needs it. Without it: Vercel's production address, http://localhost in development,
   * and otherwise OAuth is off.
   */
  PUBLIC_URL: z
    .string()
    .trim()
    .refine((v) => v === '' || publicOrigin(v) !== null, 'PUBLIC_URL must be an https address without a path (http only for localhost)')
    .optional(),
  /** Set by Vercel. */
  VERCEL_ENV: z.string().optional(),
  VERCEL_PROJECT_PRODUCTION_URL: z.string().optional(),

  /** The god token (SPEC §1.1). Only ever accepted on /admin/*. */
  ADMIN_TOKEN: z.string().min(32, 'ADMIN_TOKEN must be at least 32 characters'),
  /** false = /admin/* is not registered at all. */
  ADMIN_ROUTES_ENABLED: z.stringbool().default(true),

  /** MongoDB connection string. Must name the database, e.g. mongodb://127.0.0.1:27017/mcpost. */
  MONGODB_URI: z
    .string()
    .min(1)
    .default('mongodb://127.0.0.1:27017/mcpost')
    .refine((uri) => /^mongodb(\+srv)?:\/\//.test(uri), 'MONGODB_URI must start with mongodb:// or mongodb+srv://')
    .refine((uri) => databaseNameFromUri(uri) !== undefined, 'MONGODB_URI must include a database name (…/mcpost)'),
  /** How long to wait for MongoDB before giving up (startup and each health check). */
  MONGODB_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5000),

  /** false = no IMAP connections are held: tracked threads stop growing (SPEC §6.4). */
  WATCHER_ENABLED: z.stringbool().default(true),
  /** How often the folders IDLE doesn't cover (Sent, outside Gmail) are read, in seconds. */
  WATCH_POLL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

  /** Rate limits (SPEC §9): requests per client IP per window. */
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().min(1).default(10),
  RATE_LIMIT_ADMIN_MAX: z.coerce.number().int().min(1).default(30),
  RATE_LIMIT_MAIL_MAX: z.coerce.number().int().min(1).default(60),
  /** Messages a user's API tokens may send per day, all together (SPEC §5.5). 0 = no token can send. */
  TOKEN_SENDS_PER_DAY: z.coerce.number().int().min(0).max(1000).default(20),
  RATE_LIMIT_WINDOW: z.string().min(1).default('1 minute'),

  /** Signs session access tokens (HS256, SPEC §1.3). */
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  /** Access token lifetime in seconds (SPEC §1.3: 15 minutes). */
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  /** Refresh token lifetime in days (SPEC §1.3: 30 days). */
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** argon2id cost. Defaults follow OWASP's recommendation (19 MiB, 2 passes, 1 lane). */
  ARGON2_MEMORY_KIB: z.coerce.number().int().min(8).default(19_456),
  ARGON2_TIME_COST: z.coerce.number().int().min(1).default(2),

  /**
   * AES-256-GCM key for mailbox app passwords (SPEC §3): 32 random bytes, base64.
   * Generate one with: openssl rand -base64 32
   */
  CREDENTIALS_KEY: z
    .string()
    .trim()
    .refine(
      (v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, 'base64').length === 32,
      'CREDENTIALS_KEY must be 32 random bytes, base64-encoded (generate one with: openssl rand -base64 32)',
    ),
});

/** The origin of an address that has nothing else in it; null if it isn't one, or is plain http off this machine. */
function publicOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.href !== `${url.origin}/` || url.username) return null;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return url.protocol === 'https:' || (local && url.protocol === 'http:') ? url.origin : null;
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: string;
  trustProxy: boolean;
  /** Origin of this server, without a slash at the end. null = apps can't connect with OAuth (SPEC §1.8). */
  publicUrl: string | null;
  adminToken: string;
  adminRoutesEnabled: boolean;
  mongodbUri: string;
  mongodbTimeoutMs: number;
  watcher: {
    enabled: boolean;
    pollSeconds: number;
    /** First wait after a lost connection; it doubles up to five minutes. */
    retryMs: number;
  };
  rateLimit: {
    authMax: number;
    adminMax: number;
    /** Search, batch read and conversation, per user. */
    mailMax: number;
    window: string;
  };
  tokenSendsPerDay: number;
  auth: {
    jwtSecret: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlDays: number;
    argon2: { memoryCost: number; timeCost: number };
  };
  /** Decoded CREDENTIALS_KEY: 32 bytes. */
  credentialsKey: Buffer;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Issue messages never include the offending values, so secrets are not echoed.
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  const publicUrl =
    e.PUBLIC_URL ||
    // Previews have another address, so only the production deployment may use this one.
    (e.VERCEL_ENV === 'production' && e.VERCEL_PROJECT_PRODUCTION_URL ? `https://${e.VERCEL_PROJECT_PRODUCTION_URL}` : '') ||
    (e.NODE_ENV === 'production' ? '' : `http://localhost:${e.PORT}`);
  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    trustProxy: e.TRUST_PROXY,
    publicUrl: publicOrigin(publicUrl),
    adminToken: e.ADMIN_TOKEN,
    adminRoutesEnabled: e.ADMIN_ROUTES_ENABLED,
    mongodbUri: e.MONGODB_URI,
    mongodbTimeoutMs: e.MONGODB_TIMEOUT_MS,
    watcher: { enabled: e.WATCHER_ENABLED, pollSeconds: e.WATCH_POLL_SECONDS, retryMs: 2000 },
    rateLimit: {
      authMax: e.RATE_LIMIT_AUTH_MAX,
      adminMax: e.RATE_LIMIT_ADMIN_MAX,
      mailMax: e.RATE_LIMIT_MAIL_MAX,
      window: e.RATE_LIMIT_WINDOW,
    },
    tokenSendsPerDay: e.TOKEN_SENDS_PER_DAY,
    auth: {
      jwtSecret: e.JWT_SECRET,
      accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlDays: e.REFRESH_TOKEN_TTL_DAYS,
      argon2: { memoryCost: e.ARGON2_MEMORY_KIB, timeCost: e.ARGON2_TIME_COST },
    },
    credentialsKey: Buffer.from(e.CREDENTIALS_KEY, 'base64'),
  };
}
