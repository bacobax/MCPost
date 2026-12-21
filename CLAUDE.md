# CLAUDE.md

MCPost is a multi-user email server (Fastify + TypeScript, ESM) that reads mail over IMAP, sends over SMTP, writes drafts and tracks conversation threads. It exposes a REST API and an MCP endpoint (`/mcp`) so an LLM can use the same features with fewer rights.

**Status: step 0 of the build order done.** Every route exists but answers `501` through `notImplemented(spec)` ([src/lib/not-implemented.ts](src/lib/not-implemented.ts)). Working: the MongoDB connection, `GET /health` (with DB status), rate limiting on `/admin` and `/auth`, and the shared error format (SPEC §9). Auth guards are still pass-through placeholders. The behaviour of each route is written as a comment above its handler.

**[SPEC.md](SPEC.md) is the source of truth.** Read the relevant section before building or changing a route. Handlers and tests cite sections as `§1.4` and so on; keep those references accurate.

## Commands

```bash
npm install
cp .env.example .env     # then set ADMIN_TOKEN (>= 32 chars); see the file for the rest
npm run dev              # tsx watch on src/server.ts, http://127.0.0.1:3000
npm test                 # vitest run (app.inject + its own throwaway MongoDB; no server, never the dev DB)
npx vitest run test/guards.test.ts   # one test file
npm run typecheck        # tsc --noEmit (covers src and test)
npm run build && npm start           # compile to dist/ and run it
npm run api:test         # Bruno collection against a RUNNING server (npm run api:test -- admin)
```

Requires Node >= 24 (uses `process.loadEnvFile`, `--env-file-if-exists`). `/mcp` can't be exercised from Bruno; use `npx @modelcontextprotocol/inspector`.

## Architecture

- [src/app.ts](src/app.ts): `buildApp(config, { logger })` builds the Fastify app without listening, so tests use `app.inject()`. [src/server.ts](src/server.ts) is the entry point that listens.
- **One encapsulated plugin per credential tier**, each with its own auth guard registered as an `onRequest` hook in [src/auth/guards.ts](src/auth/guards.ts):
  - `/admin/*`: admin token only (not registered at all if `ADMIN_ROUTES_ENABLED=false`)
  - `/auth/*`: public, rate-limited
  - `/me/*`: session JWT only
  - mail routes ([src/routes/mail/](src/routes/mail/)): user API token (`mcp_…`) plus a per-route scope
  - `/mcp`: user API token only
- Scopes live in [src/auth/scopes.ts](src/auth/scopes.ts). A mail route declares its scope in route config: `{ config: { scope: 'mail:read' } }`. `LLM_PRESET` leaves out `mailboxes:write` and `mail:send`.
- [src/config.ts](src/config.ts): env is validated once with zod and mapped to an `AppConfig`.
- `app.config` and `app.mongo` (`{ client, db }`, from [src/plugins/mongo.ts](src/plugins/mongo.ts)) are decorators; their typing is in [src/types.d.ts](src/types.d.ts). `buildApp` connects to MongoDB and rejects if it can't.
- Errors: throw `AppError(status, code, message, details?)` from [src/lib/errors.ts](src/lib/errors.ts). The root error handler turns everything into `{ error, message, requestId, ...details }` and never leaks 5xx details.
- Rate limiting: [src/plugins/rate-limit.ts](src/plugins/rate-limit.ts). A route group opts in with `rateLimitHook()`, added **before** its auth guard so failed guesses are counted.
- Tests: [test/global-setup.ts](test/global-setup.ts) starts a throwaway mongod (the installed binary). Use `buildTestApp(overrides)` / `closeTestApp(app)` from [test/helpers.ts](test/helpers.ts); each app gets its own database.

## Security invariants (SPEC §1, §8, §9)

These are the design's core. Don't weaken them, and add a test when you touch one.

- The admin token is accepted on `/admin/*` only. Anywhere else it gets `403`. It is compared in constant time and never stored, returned or logged.
- API tokens can never create, rotate or revoke API tokens, because only a session can. Session tokens can't call mail routes or `/mcp`.
- There is **no send tool on MCP**. `mail:send` and `POST /drafts/:id/send` are REST only, so an LLM can only draft.
- Every query is filtered by the caller's `userId`. Another user's resource answers `404`, never `403`.
- Email content is untrusted input (prompt injection). MCP tool results must mark it as data.
- Never log `Authorization`, passwords, app passwords or tokens. Logger redaction is set in `buildApp`.

## Conventions

- ESM with `module: nodenext`: **relative imports end in `.js`** (`'../../lib/not-implemented.js'`), even though the files are `.ts`.
- TypeScript is very strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax` (use `import type` for types).
- Validate every request body with a zod schema (zod 4: `z.stringbool`, `z.prettifyError`).
- Keep these in step when adding or changing a route: the handler in `src/routes/`, the `ROUTES` table in [test/fixtures.ts](test/fixtures.ts) (method, URL, SPEC section, expected guard), and the matching `.bru` request in [api/](api/).
- Each route comment documents its request and response shape. Update it when the behaviour changes.

## Gotchas

- Secrets come only from the environment. `.env` is git-ignored; `.env.example` is the template and holds no real secrets. Don't commit `.env*` (except the example) or `api/.env`.
- Bruno secret variables never live in the collection. [scripts/bru.mjs](scripts/bru.mjs) fills `adminToken` from `.env`; pass other secrets as `BRU_<name>=…`. Run reports go to `api/reports/` (git-ignored).
- `.data/` (local MongoDB files) is git-ignored. Run the dev DB with `mongod --dbpath ./.data/db --bind_ip 127.0.0.1`; `npm run dev` and Bruno's Health test need it. The data layer is meant to sit behind repository interfaces (SPEC §10).
- Never log or return `MONGODB_URI` (Atlas URIs hold credentials); use `describeMongoUri()` from [src/lib/mongo-uri.ts](src/lib/mongo-uri.ts).
- Mail itself isn't implemented yet. The planned libraries are imapflow, nodemailer, mailparser, `@modelcontextprotocol/sdk`, the mongodb driver, argon2 and jose (SPEC §11).

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
