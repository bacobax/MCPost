# CLAUDE.md

MCPost is a multi-user email server (Fastify + TypeScript, ESM) that reads mail over IMAP, sends over SMTP, writes drafts and tracks conversation threads. It exposes a REST API and an MCP endpoint (`/mcp`) so an LLM can use the same features with fewer rights.

**Status: all steps of the build order done** (admin, auth, `/me` + API tokens, `requireApiToken`, mailboxes, reading mail, drafts, threads, watcher, MCP). Working: the MongoDB connection, `GET /health`, rate limiting, the shared error format (SPEC §9), `requireAdminToken`, all `/admin` routes (invites, users), and `/auth` register/login/refresh/logout ([src/services/auth.ts](src/services/auth.ts), exposed as `app.authService`). `requireSession` is real (JWT, then the user and session family are checked in the database on every request), as are `/me`, `/me/password` and `/me/api-tokens` ([src/routes/me.ts](src/routes/me.ts), [src/repositories/api-tokens.ts](src/repositories/api-tokens.ts)). `requireApiToken` is real too ([src/auth/guards.ts](src/auth/guards.ts); scope check, fails closed on a route with no scope). `/mailboxes` works for Gmail, Aruba and iCloud ([src/providers/index.ts](src/providers/index.ts), [src/services/mailboxes.ts](src/services/mailboxes.ts), app passwords encrypted with [src/lib/crypto.ts](src/lib/crypto.ts)); the IMAP/SMTP login test is [src/services/mail-verify.ts](src/services/mail-verify.ts), injectable as `buildApp(config, { mailVerifier })`. Reading works too: `GET /messages`, `/mailboxes/:id/messages…`, `POST /messages/search` and `/messages/batch`, folders and conversations (SPEC §4; per-user limit `app.limitMailRead`, shared with MCP) ([src/services/messages.ts](src/services/messages.ts), IMAP + mailparser in [src/services/mail-reader.ts](src/services/mail-reader.ts), injectable as `buildApp(config, { mailReader })`). Attachments can be downloaded from mail and put on drafts (SPEC §4.4, §5.2; rules in [src/lib/files.ts](src/lib/files.ts), bytes in `draftFiles`, always served as a download). Drafts work too; the user sends with `POST /me/drafts/:id/send` (session), a token that may with `POST /drafts/:id/send` or the MCP tool `send_draft` (SPEC §5.5; storage in [src/repositories/sending.ts](src/repositories/sending.ts)) ([src/services/drafts.ts](src/services/drafts.ts), [src/repositories/drafts.ts](src/repositories/drafts.ts), IMAP APPEND and SMTP in [src/services/mail-writer.ts](src/services/mail-writer.ts), injectable as `buildApp(config, { mailWriter })`). Threads can be tracked, listed, read, paused and removed ([src/services/threads.ts](src/services/threads.ts) decides what belongs to a conversation; the IMAP calls are in [src/services/thread-source.ts](src/services/thread-source.ts), injectable as `buildApp(config, { threadSource })`). The watcher adds new mail to tracked threads ([src/services/watcher.ts](src/services/watcher.ts), long-lived IMAP in [src/services/watch-source.ts](src/services/watch-source.ts), injectable as `buildApp(config, { watchSource })`); only `watcher.sync` starts or stops a mailbox worker, so call it after anything that changes whether a mailbox should be watched. `/mcp` ([src/routes/mcp.ts](src/routes/mcp.ts)) is stateless; its tools are in [src/mcp/server.ts](src/mcp/server.ts), each declared with its scope, and email content is separated in [src/mcp/untrusted.ts](src/mcp/untrusted.ts). A local file reaches a draft through a one-time upload link (SPEC §5.3; [src/services/uploads.ts](src/services/uploads.ts), [src/routes/uploads.ts](src/routes/uploads.ts)). Apps such as ChatGPT connect with OAuth (SPEC §1.8; [src/services/oauth.ts](src/services/oauth.ts), [src/routes/oauth.ts](src/routes/oauth.ts), consent screen [web/src/pages/Authorize.tsx](web/src/pages/Authorize.tsx)); a connected app is an `apiTokens` document with `oauth` set. The app's own description is loaded by [src/services/oauth-client.ts](src/services/oauth-client.ts), injectable as `buildApp(config, { clientDocumentFetcher })`. Contacts (SPEC §5.4) are in [src/services/contacts.ts](src/services/contacts.ts). Input rules shared by REST and MCP are in [src/lib/mail-input.ts](src/lib/mail-input.ts). The behaviour of each route is written as a comment above its handler.

Build order (one step at a time, each with Vitest tests, Bruno requests with real statuses, and SPEC kept in step): 0 foundation → 1 admin → 2 auth (register/login/refresh/logout) → 3 `/me` + API tokens → 4 `requireApiToken` → 5 mailboxes → 6 reading mail → 7 drafts → 8 threads → 9 watcher → 10 MCP.

The web app (SPEC §1.7) is in [web/](web/) (React + Vite, its own package.json and tsconfig), served under `/app/` by [src/routes/web.ts](src/routes/web.ts) when `web/dist` exists (`npm run build:web`). It only uses the public API; [web/src/api.ts](web/src/api.ts) holds all token handling. It is in Italian by default, with a switch to English: write every visible text as `tr('Italiano', 'English')` while rendering, never in a module constant ([web/src/lang.ts](web/src/lang.ts)), and give each new `AppError` code its Italian text in [web/src/error-messages.ts](web/src/error-messages.ts) (test/web-errors.test.ts checks). Test apps don't serve it (`webRoot: ''`). The admin's delete and user-detail logic is [src/services/user-admin.ts](src/services/user-admin.ts); deleting a user removes mailboxes before sweeping, so watchers can be stopped.

**[SPEC.md](SPEC.md) is the source of truth.** Read the relevant section before building or changing a route. Handlers and tests cite sections as `§1.4` and so on; keep those references accurate.

## Commands

```bash
npm install
cp .env.example .env     # then set ADMIN_TOKEN and JWT_SECRET (>= 32 chars each) and CREDENTIALS_KEY (openssl rand -base64 32); see the file for the rest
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
  - `/.well-known/oauth-*`, `/oauth/*`: public; the user's decision is made under `/me/oauth/*` (session). Not registered without a public address
  - `/uploads`: the secret of a one-time upload link only (SPEC §5.3)
- Scopes live in [src/auth/scopes.ts](src/auth/scopes.ts). A mail route declares its scope in route config: `{ config: { scope: 'mail:read' } }`. `LLM_PRESET` leaves out `mailboxes:write` and `mail:organize`.
- [src/config.ts](src/config.ts): env is validated once with zod and mapped to an `AppConfig`.
- `app.config` and `app.mongo` (`{ client, db }`, from [src/plugins/mongo.ts](src/plugins/mongo.ts)) are decorators; their typing is in [src/types.d.ts](src/types.d.ts). `buildApp` connects to MongoDB and rejects if it can't.
- Errors: throw `AppError(status, code, message, details?)` from [src/lib/errors.ts](src/lib/errors.ts). The root error handler turns everything into `{ error, message, requestId, ...details }` and never leaks 5xx details.
- Data access: collection types and indexes in [src/db/collections.ts](src/db/collections.ts) (`ensureIndexes` runs at startup); queries only in [src/repositories/](src/repositories/), which return API-ready views (ISO date strings, hex ids) and use projections so secrets (`codeHash`, `passwordHash`) are never read for responses. Routes validate with zod (`FastifyPluginAsyncZod`, params via `idParams` from [src/lib/ids.ts](src/lib/ids.ts)) and declare response schemas.
- Services ([src/services/](src/services/)) hold the logic and the security decisions; routes only validate and call them. No transactions (standalone mongod): multi-step writes are ordered so each step is a single atomic write, with a compensating write on failure (see `register`), and races are covered by tests.
- Secrets helpers in [src/lib/tokens.ts](src/lib/tokens.ts): `randomSecret(prefix)`, `sha256Hex`, `matchesDigest` (constant time), `bearerToken`.
- Rate limiting: [src/plugins/rate-limit.ts](src/plugins/rate-limit.ts). A route group opts in with `rateLimitHook()`, added **before** its auth guard so failed guesses are counted. The one exception is `POST /me/password`, limited in `preHandler` (after the session guard) because it guards the current password of an already logged-in caller.
- Tests: [test/global-setup.ts](test/global-setup.ts) starts a throwaway mongod (the installed binary). Use `buildTestApp(overrides)` / `closeTestApp(app)` from [test/helpers.ts](test/helpers.ts); each app gets its own database.

## Security invariants (SPEC §1, §8, §9)

These are the design's core. Don't weaken them, and add a test when you touch one.

- The admin token is accepted on `/admin/*` only. Anywhere else it gets `403`. It is compared in constant time and never stored, returned or logged.
- An upload link does one thing: it adds one file to one draft, once. Don't let it read, send or live longer.
- API tokens can never create, rotate or revoke API tokens, because only a session can. Session tokens can't call mail routes or `/mcp`.
- Only a session can approve an OAuth app, and only the user's choice sets its rights: never the `scope` it asks for. Its token works on routes with `acceptsOAuth` (`/mcp`) only, and renewing never changes its rights.
- An app's `client_id` is an address a stranger chose: fetch it only through `fetchClientDocument` (public addresses only) and only for a signed-in user. Never show an app's name without its host.
- Contacts give no permission: a token can write them, so never use them to decide who mail can go to. Drafts take addresses, not names.
- Organising never deletes for good: no EXPUNGE that could reach another message ([src/services/mail-organizer.ts](src/services/mail-organizer.ts), injectable as `buildApp(config, { mailOrganizer })`).
- **A token sends only what the user allowed when creating it** (`sendTo`: `none` by default, `approved`, `anyone`; SPEC §5.5). It is not a scope and no preset sets it. All token sends go through `sendByToken` in [src/services/drafts.ts](src/services/drafts.ts): recipient check, daily limit in MongoDB, log entry before the message leaves, never a draft that may already be out. `ToolContext.drafts` has no send; `ToolContext.send` is null for `none`.
- Approving a recipient (`/me/recipients`) and reading the send log are session only. A token must never be able to widen who it can send to.
- After an SMTP failure without an answer (`send_unconfirmed`) only the user may send that draft again.
- Every query is filtered by the caller's `userId`. Another user's resource answers `404`, never `403`.
- Email content is untrusted input (prompt injection). MCP tool results must mark it as data: a new result field counts as email content unless it is added to `TRUSTED` in `untrusted.ts`.
- Never log `Authorization`, passwords, app passwords or tokens. Logger redaction is set in `buildApp`.

## Conventions

- ESM with `module: nodenext`: **relative imports end in `.js`** (`'../../lib/errors.js'`), even though the files are `.ts`.
- TypeScript is very strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax` (use `import type` for types).
- Validate every request body with a zod schema (zod 4: `z.stringbool`, `z.prettifyError`).
- Keep these in step when adding or changing a route: the handler in `src/routes/`, the `ROUTES` table in [test/fixtures.ts](test/fixtures.ts) (method, URL, SPEC section, expected guard), and the matching `.bru` request in [api/](api/).
- Fastify passes `null` (not `undefined`) as the body of a request without one: optional bodies use `.nullish()`.
- Each route comment documents its request and response shape. Update it when the behaviour changes.

## Gotchas

- Secrets come only from the environment. `.env` is git-ignored; `.env.example` is the template and holds no real secrets. Don't commit `.env*` (except the example) or `api/.env`.
- Bruno secret variables never live in the collection. [scripts/bru.mjs](scripts/bru.mjs) fills `adminToken` from `.env`; pass other secrets as `BRU_<name>=…`. Run reports go to `api/reports/` (git-ignored).
- `.data/` (local MongoDB files) is git-ignored. Run the dev DB with `mongod --dbpath ./.data/db --bind_ip 127.0.0.1`; `npm run dev` and Bruno's Health test need it. The data layer is meant to sit behind repository interfaces (SPEC §10).
- Never log or return `MONGODB_URI` (Atlas URIs hold credentials); use `describeMongoUri()` from [src/lib/mongo-uri.ts](src/lib/mongo-uri.ts).
- In use: imapflow, nodemailer and mailparser, `@modelcontextprotocol/sdk`, unpdf (SPEC §11). PDFs are parsed only in a thread of their own ([src/lib/pdf-text.ts](src/lib/pdf-text.ts)); [src/lib/pdf-worker.ts](src/lib/pdf-worker.ts) is run by Node as it is, so it takes no relative imports. Tests never contact a provider: the login test, the reader, the writer, the thread lookups and the watcher connections are faked (`mailVerifier`, `mailReader`, `mailWriter`, `threadSource`, `watchSource`; the watcher is off in `testConfig`), and the real verifier is tested against a local fake IMAP server and `smtp-server` (test/mail-verify.test.ts). Whether Gmail, Aruba and iCloud themselves accept a login can only be checked by hand, with a real app password (README, Bruno). Passwords use `@node-rs/argon2` (not `argon2`: npm here blocks install scripts, which that package needs).
- Tests use argon2 cost 8 KiB / 1 pass (`testConfig`), so hashing stays fast; production uses the config defaults.
- Bruno runs depend on order: Admin / Create invite saves `inviteCode` for Auth / Register (a second invite is the one revoked); Register makes a random username/password each run; Login and Refresh save `accessToken` / `refreshToken`; Me / Create API token (full preset) saves `apiTokenId` / `apiToken` for the mail folders (Rotate replaces `apiToken`), Me / Create LLM API token saves `llmApiToken` for the scope-403 check in Mailboxes; Mailboxes / Register mailbox and Remove mailbox log in to a real provider, so they skip themselves unless `mailboxAddress` and `appPassword` are set; Threads / Track thread also needs `trackMessageId` (a real Message-ID, set in your own environment) and saves `threadId` for Get, Update and Untrack; Contacts / Save contact saves `contactId`; Me / Approve recipient saves `recipientId`; Me / Change password sets `password` to `newPassword`. Anything that ends a session or token (Sign out: revoke both API tokens, a 401 check on a mail route, Logout, a 401 check on `/me`) is its own last folder, because `/me` rejects an access token as soon as its session is revoked. All as runtime variables, never in files.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
