import { z } from 'zod';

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

  /** The god token (SPEC §1.1). Only ever accepted on /admin/*. */
  ADMIN_TOKEN: z.string().min(32, 'ADMIN_TOKEN must be at least 32 characters'),
  /** false = /admin/* is not registered at all. */
  ADMIN_ROUTES_ENABLED: z.stringbool().default(true),

  /** Not used yet: the scaffold has no DB connection. */
  MONGODB_URI: z.string().min(1).default('mongodb://127.0.0.1:27017/mcpost'),
  /** Not used yet: AES-256-GCM key for mailbox app passwords (SPEC §3). */
  CREDENTIALS_KEY: z.string().optional(),
  /** Not used yet: signs session access tokens (SPEC §1.3). */
  JWT_SECRET: z.string().optional(),
});

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: string;
  adminToken: string;
  adminRoutesEnabled: boolean;
  mongodbUri: string;
  credentialsKey: string | undefined;
  jwtSecret: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Issue messages never include the offending values, so secrets are not echoed.
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    adminToken: e.ADMIN_TOKEN,
    adminRoutesEnabled: e.ADMIN_ROUTES_ENABLED,
    mongodbUri: e.MONGODB_URI,
    credentialsKey: e.CREDENTIALS_KEY,
    jwtSecret: e.JWT_SECRET,
  };
}
