import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = 'http://127.0.0.1:3000';

export default defineConfig({
  // Fastify serves the build at /app/; the API keeps the root paths.
  base: '/app/',
  plugins: [react()],
  server: {
    proxy: Object.fromEntries(
      ['/auth', '/me', '/admin', '/mailboxes', '/messages', '/drafts', '/contacts', '/threads', '/oauth'].map((path) => [path, api]),
    ),
  },
});
