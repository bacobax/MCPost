# MCPost

A multi-user email server built with Fastify. It reads mail over IMAP, writes drafts, and tracks conversation threads. It has a REST API and an MCP endpoint for LLMs. The full design is in [SPEC.md](SPEC.md).

**Status: all ten steps of the build order are done.** Each route's behaviour is written as a comment above its handler in `src/routes/`. Working: the database connection, `GET /health`, rate limiting, the shared error format (SPEC §9), the admin token check, the admin routes for invites and users (SPEC §1.2), registration, login, refresh and logout (SPEC §1.2, §1.3), the account routes: profile, password change and API token management (SPEC §1.3, §1.4), the API token check for mail routes (SPEC §1.4), and mailboxes for **Gmail**, **Aruba** and **iCloud** (SPEC §2, §3). Reading mail (`GET /messages`, `/mailboxes/:id/messages…`, SPEC §4) works too, with search, batch read, conversations and folder listing. Drafts work too, and sending them takes the signed-in user: no API token can send (SPEC §5). Tracking conversations (`/threads`, SPEC §6) works too, and the watcher adds new mail to tracked threads as it arrives (SPEC §6.4). The MCP endpoint (SPEC §8) offers the same features to an LLM, which can ask for a draft to be sent but can't send it. Mail can be marked, archived, moved and trashed with the `mail:organize` scope, which the LLM preset leaves out (SPEC §4.3), and attachments can be downloaded and put on drafts (SPEC §4.4, §5.2). Over MCP the assistant can read text files, pictures and the text of PDFs (SPEC §8), and an assistant that can run commands can put a file from your computer on a draft through a one-time upload link (SPEC §5.3), then give you a link that opens the draft for you to send.

## Setup

```bash
npm install
cp .env.example .env   # then fill in ADMIN_TOKEN and JWT_SECRET (openssl rand -base64 48) and CREDENTIALS_KEY (openssl rand -base64 32)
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

## Web app

```bash
npm run build:web        # installs web/ and builds it to web/dist
npm run dev              # then open http://localhost:3000/app/
```

The server serves `web/dist` under `/app/` when it exists (restart after the first build). While working on the UI, `npm --prefix web run dev` reloads on save and forwards API calls to port 3000. The sign-in cookie is `Secure`: browsers accept it on `localhost`, but over a network you need HTTPS, and Safari needs it even on `localhost`.

## Bruno

Open `api/` as a collection in the Bruno app and select the **local** environment. The `.bru` files are shared on purpose (they are the API documentation and the test suite behind `npm run api:test`), so keep your own values out of them: don't type a real username, password or invite code into a request body or into `local`. For personal values, clone `local` into an environment named **personal** (`api/environments/personal.bru`, git-ignored) and select that one. Tokens and passwords are *secret* variables: their values stay on your machine, never in these files. For local development, set `adminToken` to the `ADMIN_TOKEN` value from `.env`.

`npm run api:test` fills `adminToken` from `.env` by itself. Other secrets can be passed as `BRU_<name>`, for example `BRU_apiToken=mcp_… npm run api:test`. Results are saved to `api/reports/last-run.json`.

### Trying a real mailbox

The automated checks never contact a mail provider. To confirm that a real mailbox can be registered (this logs in to Gmail, Aruba or iCloud over IMAP and SMTP), do it yourself with your own credentials:

1. **Gmail:** turn on 2-step verification, then create an *app password* (Google account → Security → App passwords). **Aruba:** use the mailbox password. **iCloud:** turn on two-factor authentication, then create an *app-specific password* (account.apple.com → Sign-In and Security → App-Specific Passwords) and use your `@icloud.com`, `@me.com` or `@mac.com` address.
2. Run the server (`npm run dev`), log in as a user (Bruno: Auth / Register, Login) and create a full-scope API token (Me / Create API token).
3. In your own, git-ignored Bruno environment (**personal**, cloned from **local**), set `mailboxProvider` (`gmail`, `aruba` or `icloud`) and `mailboxAddress`, and store the password in the **secret** variable `appPassword`. Then send Mailboxes / Register mailbox. It is skipped while those are unset.
4. Expect `201` and the mailbox in Mailboxes / List mailboxes. `422 mailbox_login_failed` means the provider refused that IMAP or SMTP login (wrong address or password, or no app password); `502 mail_server_unreachable` means it could not be reached.

From the command line instead: `BRU_appPassword='…' BRU_mailboxAddress=you@gmail.com BRU_mailboxProvider=gmail npm run api:test`. Type the password into Bruno or the shell yourself; it is never stored in a file, and it is kept in the database only encrypted.

Bruno can't act as a real MCP client. Use MCP Inspector for `/mcp`:

```bash
npx @modelcontextprotocol/inspector
```

Choose the **Streamable HTTP** transport, the URL `http://127.0.0.1:3000/mcp`, and add the header `Authorization: Bearer mcp_…` with an LLM token (Bruno: Me / Create LLM API token). If Inspector connects from the browser itself instead of through its proxy, the server refuses it (`403`).

## Deployment

The `Dockerfile` builds the API and the web app into one image. It needs an always-on host, **one** instance only, and MongoDB (SPEC §12).

```bash
docker build -t mcpost .
docker run -p 127.0.0.1:3000:3000 --env-file .env -e HOST=0.0.0.0 -e MONGODB_URI=mongodb+srv://… mcpost
```

Before putting it on the internet:

- **HTTPS is required** (a reverse proxy or the host's own). Without it the sign-in cookie is refused.
- New `ADMIN_TOKEN`, `JWT_SECRET` and `CREDENTIALS_KEY` for production, set as host secrets. Keep a copy of `CREDENTIALS_KEY`: without it the stored mailbox passwords can't be read.
- `TRUST_PROXY=true` only if exactly one proxy sits in front (rate limits count by client IP).
- `ADMIN_ROUTES_ENABLED=false` once your invites are made, or block `/admin` at the proxy.
- Reading has been used from Claude against a real Gmail account. Not yet tried against a real Aruba or iCloud account, or MCP Inspector.

### Vercel (watcher off)

[vercel.json](vercel.json) deploys the server and web app as one Vercel Function, entered through [server.js](server.js). The watcher needs a process that stays up, so it is off here: tracked threads don't gain new replies on their own. You need a hosted MongoDB (e.g. Atlas) that accepts connections from Vercel.

```bash
npx vercel login
npx vercel link --yes --project mcpost
node scripts/vercel-env.mjs      # sets the variables; secrets are kept in .env.vercel.local
npx vercel deploy --prod
```

If `.env` points at a hosted database, the script reuses that address and its `CREDENTIALS_KEY`: the key must match what encrypted the stored mail passwords. Change variables, then deploy again for them to apply.

The `overrides` entry in [package.json](package.json) keeps `@fastify/static` on a CommonJS `content-disposition`: Vercel's loader can't `require()` the ES module one, and the server crashes on start. Check with `node --no-experimental-require-module dist/server.js` before removing it.

Vercel limits request and response bodies to 4.5 MB by default: downloading a larger attachment fails there, and so does uploading a file over about 3 MB onto a draft (about 4 MB through an upload link).

Rate limits are counted in memory, so each running copy counts on its own. [.vercelignore](.vercelignore) lists the only files uploaded.

## Database

MongoDB. The server connects at startup and refuses to start if the database can't be reached. In development, run it locally (data in `.data/db/`, git-ignored):

```bash
mongod --dbpath ./.data/db --bind_ip 127.0.0.1
```

`npm test` doesn't need it: the tests start their own throwaway MongoDB, using the installed `mongod`, and never touch the dev database.
