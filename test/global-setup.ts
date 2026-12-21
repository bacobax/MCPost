import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';
import { MongoMemoryServer } from 'mongodb-memory-server-core';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Base URI of the throwaway test MongoDB, without a database name. */
    mongoUri: string;
  }
}

/** The locally installed mongod and its version, so no binary has to be downloaded. */
function systemMongod(): { systemBinary: string; version: string } | undefined {
  if (process.env.MONGOMS_SYSTEM_BINARY) return undefined; // the library reads it itself
  try {
    const systemBinary = execFileSync('which', ['mongod'], { encoding: 'utf8' }).trim();
    const out = execFileSync(systemBinary, ['--version'], { encoding: 'utf8' });
    const version = /db version v(\d+\.\d+\.\d+)/.exec(out)?.[1];
    return version ? { systemBinary, version } : undefined;
  } catch {
    return undefined;
  }
}

export default async function setup(project: TestProject) {
  const binary = systemMongod();
  const server = await MongoMemoryServer.create(binary ? { binary } : {});
  project.provide('mongoUri', server.getUri());
  return async () => {
    await server.stop();
  };
}
