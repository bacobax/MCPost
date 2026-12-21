import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';

let config: AppConfig;
let app: FastifyInstance;
try {
  config = loadConfig();
  app = await buildApp(config);
} catch (err) {
  // Startup errors (bad config, database unreachable) carry clean messages without secrets.
  console.error(`[mcpost] failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    process.exit(0);
  });
}

try {
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
