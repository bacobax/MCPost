import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Starts a throwaway MongoDB for the whole run; tests never touch the dev database.
    globalSetup: ['test/global-setup.ts'],
    // Allows a cold mongod start on the first run.
    hookTimeout: 30_000,
    // Some tests build a whole app (a new database and its indexes) inside the test. With every file
    // running at once that can pass the 5s default on a busy machine.
    testTimeout: 20_000,
  },
});
