#!/usr/bin/env node
// Runs the Bruno collection (api/) against a running server, from the command line.
//
//   npm run api:test                   # whole collection
//   npm run api:test -- admin          # one folder
//   npm run api:test -- "auth/Login.bru"
//
// Secret variables are not stored in the collection files. For local development this script
// fills `adminToken` from the project's git-ignored .env (a throwaway dev value). Other secrets
// can be passed through the environment as BRU_<NAME>, e.g. BRU_apiToken=mcp_… npm run api:test.
// Results are also written to api/reports/last-run.json (git-ignored) for scripts and agents.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = join(root, 'api');
const envFile = join(root, '.env');

if (existsSync(envFile)) process.loadEnvFile(envFile);

const envVars = [];
if (process.env.ADMIN_TOKEN) envVars.push(`adminToken=${process.env.ADMIN_TOKEN}`);
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith('BRU_') && value) envVars.push(`${key.slice(4)}=${value}`);
}

const paths = process.argv.slice(2);
mkdirSync(join(apiDir, 'reports'), { recursive: true });

const args = [
  'run',
  ...(paths.length ? paths : ['.']),
  '-r',
  '--env',
  'local',
  ...envVars.flatMap((v) => ['--env-var', v]),
  '--reporter-json',
  'reports/last-run.json',
];

const bru = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'bru.cmd' : 'bru');
const result = spawnSync(bru, args, { cwd: apiDir, stdio: 'inherit' });
process.exit(result.status ?? 1);
