// Sets the production variables of the linked Vercel project. Run it yourself: node scripts/vercel-env.mjs
// Generates the three server secrets once and keeps them in .env.vercel.local (git-ignored), so running
// it again never changes CREDENTIALS_KEY, which would make stored mail passwords unreadable.
// If .env points at a hosted database, that address and its CREDENTIALS_KEY are used: both servers
// then share the data, and the key has to match what encrypted the stored passwords.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseEnv } from 'node:util';

const FILE = '.env.vercel.local';
const VERCEL = ['--yes', 'vercel@69.7.0'];

/** Asks without echoing, since a MongoDB address holds its password. */
function askHidden(question) {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
    muted = true;
  });
}

const saved = {};
if (existsSync(FILE)) {
  for (const line of readFileSync(FILE, 'utf8').split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match) saved[match[1]] = match[2];
  }
}
const local = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
if (local.MONGODB_URI && !/\/\/(?:[^/]*@)?(127\.|localhost|\[::1\])/.test(local.MONGODB_URI)) {
  if (!local.CREDENTIALS_KEY) {
    console.error('.env points at a hosted database but has no CREDENTIALS_KEY: add the one that goes with it.');
    process.exit(1);
  }
  saved.MONGODB_URI = local.MONGODB_URI;
  saved.CREDENTIALS_KEY = local.CREDENTIALS_KEY;
}
saved.ADMIN_TOKEN ??= randomBytes(32).toString('base64url');
saved.JWT_SECRET ??= randomBytes(32).toString('base64url');
saved.CREDENTIALS_KEY ??= randomBytes(32).toString('base64');
saved.MONGODB_URI ??= await askHidden('MongoDB address (mongodb+srv://…/mcpost), then Enter: ');
if (!/^mongodb(\+srv)?:\/\/[^/]+\/[^/?]+/.test(saved.MONGODB_URI)) {
  console.error('That address must start with mongodb:// or mongodb+srv:// and end with a database name, e.g. /mcpost');
  process.exit(1);
}
writeFileSync(FILE, Object.entries(saved).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });

// No NODE_ENV: Vercel sets it at run time, and setting it here would make the build skip dev tools.
const variables = { ...saved, TRUST_PROXY: 'true', WATCHER_ENABLED: 'false' };
for (const [name, value] of Object.entries(variables)) {
  const run = spawnSync('npx', [...VERCEL, 'env', 'add', name, 'production', '--force'], {
    input: value,
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    console.error(`Could not set ${name}:\n${run.stderr}`);
    process.exit(1);
  }
  console.log(`set ${name}`);
}
console.log(`\nDone. Your admin token is in ${FILE}; keep that file safe.`);
