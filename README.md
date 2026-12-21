# MCPost

A multi-user email server built with Fastify. It reads mail over IMAP, writes drafts, and tracks conversation threads. It has a REST API and an MCP endpoint for LLMs. The full design is in [SPEC.md](SPEC.md).

**Status: step 3 of the build order.** Every route exists; the ones not built yet answer `501` and have their specification written as a comment above them in `src/routes/`. Working so far: the database connection, `GET /health`, rate limiting, the shared error format (SPEC §9), the admin token check, the admin routes for invites and users (SPEC §1.2), registration, login, refresh and logout (SPEC §1.2, §1.3), and the account routes: profile, password change and API token management (SPEC §1.3, §1.4).

## Setup

```bash
npm install
cp .env.example .env   # then fill in ADMIN_TOKEN and JWT_SECRET (openssl rand -base64 48)
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the server with reload on change (http://127.0.0.1:3000) |
| `npm test` | Run the automated tests (Vitest + `app.inject`, with their own throwaway database) |
| `npm run typecheck` | Check types |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run api:test` | Run the Bruno collection against the running server |

## Layout

```
src/
  app.ts            builds the app; one plugin per credential tier
  server.ts         entry point
  config.ts         environment validation (zod)
  plugins/          MongoDB connection, rate limiting
  db/collections.ts collection document types and indexes (SPEC §10)
  repositories/     all database access (invites, users, sessions, …)
  services/         business logic (auth.ts: register, login, refresh, logout, session check, password change)
  lib/errors.ts     shared error format (SPEC §9.1)
  auth/guards.ts    one auth guard per tier (the API token guard is still a placeholder)
  auth/scopes.ts    API token scopes and the LLM preset
  routes/           admin, auth, me, mail/{mailboxes,messages,drafts,threads}, mcp
test/               Vitest tests
api/                Bruno collection
scripts/bru.mjs     command-line runner for the Bruno collection
```

## Bruno

Open `api/` as a collection in the Bruno app and select the **local** environment. The `.bru` files are shared on purpose (they are the API documentation and the test suite behind `npm run api:test`), so keep your own values out of them: don't type a real username, password or invite code into a request body or into `local`. For personal values, clone `local` into an environment named **personal** (`api/environments/personal.bru`, git-ignored) and select that one. Tokens and passwords are *secret* variables: their values stay on your machine, never in these files. For local development, set `adminToken` to the `ADMIN_TOKEN` value from `.env`.

`npm run api:test` fills `adminToken` from `.env` by itself. Other secrets can be passed as `BRU_<name>`, for example `BRU_apiToken=mcp_… npm run api:test`. Results are saved to `api/reports/last-run.json`.

Bruno can't act as a real MCP client. Use MCP Inspector for `/mcp`:

```bash
npx @modelcontextprotocol/inspector
```

## Database

MongoDB. The server connects at startup and refuses to start if the database can't be reached. In development, run it locally (data in `.data/db/`, git-ignored):

```bash
mongod --dbpath ./.data/db --bind_ip 127.0.0.1
```

`npm test` doesn't need it: the tests start their own throwaway MongoDB, using the installed `mongod`, and never touch the dev database.
