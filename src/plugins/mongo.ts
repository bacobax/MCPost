import fp from 'fastify-plugin';
import { MongoClient } from 'mongodb';
import { describeMongoUri } from '../lib/mongo-uri.js';

export interface MongoPluginOptions {
  uri: string;
  /** How long to wait for a server, at startup and per operation. */
  timeoutMs: number;
}

/**
 * Connects to MongoDB at startup and exposes `app.mongo = { client, db }` to every route group
 * (wrapped in fastify-plugin, so the decorator is visible outside this plugin).
 *
 * - Startup fails fast with a clean message if the database can't be reached.
 *   The message names the host and database only: never the URI, which may hold credentials.
 * - The client is closed when the app closes.
 * - Collections and indexes are created by the features that own them (from step 1 on).
 */
export const mongoPlugin = fp<MongoPluginOptions>(
  async (app, opts) => {
    const client = new MongoClient(opts.uri, {
      appName: 'mcpost',
      serverSelectionTimeoutMS: opts.timeoutMs,
    });

    try {
      await client.connect();
    } catch (err) {
      await client.close().catch(() => {});
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not connect to MongoDB at ${describeMongoUri(opts.uri)}: ${reason}`);
    }

    // client.db() uses the database named in the URI (config validation guarantees there is one).
    app.decorate('mongo', { client, db: client.db() });
    app.addHook('onClose', async () => {
      await client.close();
    });
  },
  { name: 'mongo' },
);
