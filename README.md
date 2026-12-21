# MCPost

A multi-user email server built with Fastify. It reads mail over IMAP, writes drafts, and tracks conversation threads. It has a REST API and an MCP endpoint for LLMs. The full design is in [SPEC.md](SPEC.md).

**Status: scaffold.** Every route exists. Each one answers `501` and has its specification written as a comment above it in `src/routes/`. `GET /health` is the only route that works.

## Setup

```bash
npm install
cp .env.example .env   # then fill in ADMIN_TOKEN etc. (openssl rand -base64 48)
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the server with reload on change (http://127.0.0.1:3000) |
| `npm test` | Run the automated tests (Vitest + `app.inject`, no server or database needed) |
| `npm run typecheck` | Check types |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run api:test` | Run the Bruno collection against the running server |

## Layout

```
src/
  app.ts            builds the app; one plugin per credential tier
  server.ts         entry point
  config.ts         environment validation (zod)
  auth/guards.ts    one auth guard per tier (placeholders for now)
  auth/scopes.ts    API token scopes and the LLM preset
  routes/           admin, auth, me, mail/{mailboxes,messages,drafts,threads}, mcp
test/               Vitest tests
api/                Bruno collection
scripts/bru.mjs     command-line runner for the Bruno collection
```

## Bruno

Open `api/` as a collection in the Bruno app and select the **local** environment. Tokens and passwords are *secret* variables: their values stay on your machine, never in these files. For local development, set `adminToken` to the `ADMIN_TOKEN` value from `.env`.

`npm run api:test` fills `adminToken` from `.env` by itself. Other secrets can be passed as `BRU_<name>`, for example `BRU_apiToken=mcp_… npm run api:test`. Results are saved to `api/reports/last-run.json`.

Bruno can't act as a real MCP client. Use MCP Inspector for `/mcp`:

```bash
npx @modelcontextprotocol/inspector
```

## Database

There's no database connection yet. In development MongoDB will run locally:

```bash
mongod --dbpath ./.data/db --bind_ip 127.0.0.1
```
