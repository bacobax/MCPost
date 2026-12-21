import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Starts a throwaway MongoDB for the whole run; tests never touch the dev database.
    globalSetup: ['test/global-setup.ts'],
    // Allows a cold mongod start on the first run.
    hookTimeout: 30_000,
  },
});
