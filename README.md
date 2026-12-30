# MCPost

**An email server built for AI assistants: they can read your mail and write drafts, but they can never press Send.**

MCPost connects several mailboxes (Gmail, iCloud, Aruba) over IMAP/SMTP and exposes them two ways: a REST API with a small web app for people, and an [MCP](https://modelcontextprotocol.io) endpoint for LLMs. The LLM gets fewer rights than the human by design.

> Built with Fastify, TypeScript, MongoDB and React. About 8,000 lines of server code, 390 automated tests, and a [specification](SPEC.md) that the code and tests cite section by section.

## What it does

- **Read:** search, batch-read and follow conversations across mailboxes; download attachments; read the text of PDFs.
- **Write:** create, edit, reply to and forward drafts, attach files (including from the user's computer through a one-time upload link).
- **Contacts:** an address book, so you can ask an assistant to write to a person by name.
- **Track:** follow a conversation thread; a background watcher adds new replies as they arrive.
- **Organise:** mark, archive, move and trash mail (never delete for good). Off by default for LLM tokens.
- **Connect:** apps such as ChatGPT sign in with OAuth; you choose what each may do on a consent screen.
- **Send:** only the signed-in human can send. An LLM calls `request_send`, gets a review link, and the user checks and presses Send.

## How it is built

```mermaid
flowchart LR
  subgraph Clients
    H[Person<br/>web app / REST]
    L[LLM<br/>MCP client]
    A[Admin<br/>invites and users]
  end

  H -- "session JWT" --> ME["/me, /auth"]
  H -- "API token + scope" --> MAIL["Mail routes<br/>mailboxes, messages,<br/>drafts, threads"]
  L -- "LLM-preset API token" --> MCP["/mcp<br/>stateless tools"]
  A -- "admin token" --> ADM["/admin"]

  MCP --> SVC
  MAIL --> SVC
  ME --> SVC
  ADM --> SVC

  SVC["Services<br/>auth, messages, drafts,<br/>threads, watcher"] --> REPO["Repositories"]
  REPO --> DB[("MongoDB<br/>passwords encrypted<br/>AES-256-GCM")]
  SVC --> IMAP["IMAP / SMTP<br/>Gmail, iCloud, Aruba"]
```

Each credential type is accepted in exactly one place, and each route plugin has its own guard, so a token cannot leak into another tier. Handlers stay thin; business rules live in `services/`, and all database access in `repositories/`.

## Design decisions worth knowing

| Decision | Why |
|---|---|
| **No API token can send mail unless the user says so** when creating it: only to recipients they approved, or to anyone. Approving a recipient needs a login session. | A hijacked or confused LLM can draft but not send, or reaches only people the user chose. Sends are limited per day and recorded where the token can't reach. |
| **Email content is wrapped in random "untrusted data" markers** in every MCP result ([`src/mcp/untrusted.ts`](src/mcp/untrusted.ts)). | Prompt injection through an email body is the main risk of giving an LLM a mailbox. |
| **The admin token is refused on `/mcp` and on user routes.** No admin action exists as an MCP tool. | The most powerful credential is unreachable from the LLM side. |
| **Tokens carry scopes; the LLM preset leaves out mailbox registration and organising.** | Least privilege: read, draft, track and keep contacts only. |
| **Mailbox app passwords are encrypted at rest** (AES-256-GCM); logins and token comparisons are constant-time. | A database leak alone does not expose mailboxes. |
| **Every service is injectable** (`buildApp(config, { mailReader, mailWriter, ... })`). | Tests run the whole app with fake mail servers and a throwaway MongoDB; no real mailbox is ever contacted. |
| **A spec first.** [SPEC.md](SPEC.md) is the source of truth and was built step by step (steps 0 to 10, each with tests). | Behaviour is written down before it is coded, and tests cite the section they check. |

## Quick start

Requires Node 24 or newer and MongoDB.

```bash
npm install
cp .env.example .env      # fill ADMIN_TOKEN, JWT_SECRET, CREDENTIALS_KEY (commands are in the file)
mongod --dbpath ./.data/db --bind_ip 127.0.0.1
npm run dev               # http://127.0.0.1:3000
npm run build:web         # optional: the web app, served at /app/
```

| Command | What it does |
|---|---|
| `npm test` | Runs about 390 tests (Vitest, `app.inject`) against a throwaway MongoDB |
| `npm run typecheck` | Type-checks `src` and `test` |
| `npm run api:test` | Runs the Bruno API collection against a running server |

To try the MCP endpoint, use `npx @modelcontextprotocol/inspector` with the Streamable HTTP transport, the URL `http://127.0.0.1:3000/mcp` and an LLM API token.

### Connecting ChatGPT

ChatGPT signs in with OAuth instead of taking a token (SPEC §1.8). Custom MCP servers depend on your ChatGPT plan.

1. Deploy MCPost over HTTPS with the web app built, and set `PUBLIC_URL` to its address (on Vercel the production address is found by itself).
2. In ChatGPT: **Plugins → + → Add custom MCP server**, with the address `https://<your server>/mcp` and **OAuth**.
3. MCPost opens: sign in, choose what ChatGPT may do and whether it can send, and press **Allow**.

It is then listed under **API access** in the web app, where you can disconnect it. Tokens made by hand keep working for clients that take one.

## Project layout

```
src/
  app.ts            builds the app (one plugin per credential tier)
  routes/           admin, auth, me, mail/{mailboxes,messages,drafts,contacts,threads}, mcp, oauth, uploads
  services/         business logic: auth, messages, drafts, contacts, threads, watcher
  repositories/     all database access
  mcp/              MCP tools and the untrusted-content wrapper
  auth/             guards and token scopes
  providers/        Gmail, iCloud and Aruba server settings
test/               Vitest suites (auth matrix, MCP, drafts, watcher, IMAP reader, ...)
api/                Bruno collection: the API docs and an end-to-end check
web/                React + Vite web app
SPEC.md             the full design
```

## Status

All ten steps of the build order are done. Reading mail has been used from Claude against a real Gmail account; Aruba and iCloud are covered by tests but not yet tried against real accounts.

---

# Reference

### Web app

```bash
npm run build:web        # installs web/ and builds it to web/dist
npm run dev              # then open http://localhost:3000/app/
```

The server serves `web/dist` under `/app/` when it exists (restart after the first build). While working on the UI, `npm --prefix web run dev` reloads on save and forwards API calls to port 3000. The sign-in cookie is `Secure`: browsers accept it on `localhost`, but over a network you need HTTPS, and Safari needs it even on `localhost`.

### Bruno

Open `api/` as a collection in the Bruno app and select the **local** environment. The `.bru` files are shared on purpose (they are the API documentation and the test suite behind `npm run api:test`), so keep your own values out of them: don't type a real username, password or invite code into a request body or into `local`. For personal values, clone `local` into an environment named **personal** (`api/environments/personal.bru`, git-ignored) and select that one. Tokens and passwords are *secret* variables: their values stay on your machine, never in these files. For local development, set `adminToken` to the `ADMIN_TOKEN` value from `.env`.

`npm run api:test` fills `adminToken` from `.env` by itself. Other secrets can be passed as `BRU_<name>`, for example `BRU_apiToken=mcp_… npm run api:test`. Results are saved to `api/reports/last-run.json`.

#### Trying a real mailbox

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

### Deployment

The `Dockerfile` builds the API and the web app into one image. It needs an always-on host, **one** instance only, and MongoDB (SPEC §12).

```bash
docker build -t mcpost .
docker run -p 127.0.0.1:3000:3000 --env-file .env -e HOST=0.0.0.0 -e MONGODB_URI=mongodb+srv://… mcpost
```

Before putting it on the internet:

- **HTTPS is required** (a reverse proxy or the host's own). Without it the sign-in cookie is refused.
- New `ADMIN_TOKEN`, `JWT_SECRET` and `CREDENTIALS_KEY` for production, set as host secrets. Keep a copy of `CREDENTIALS_KEY`: without it the stored mailbox passwords can't be read.
- `PUBLIC_URL` set to the server's `https` address, if apps are to connect with OAuth.
- `TRUST_PROXY=true` only if exactly one proxy sits in front (rate limits count by client IP).
- `ADMIN_ROUTES_ENABLED=false` once your invites are made, or block `/admin` at the proxy.
- Reading has been used from Claude against a real Gmail account. Not yet tried against a real Aruba or iCloud account, or MCP Inspector.

#### Vercel (watcher off)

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

### Database

MongoDB. The server connects at startup and refuses to start if the database can't be reached. In development, run it locally (data in `.data/db/`, git-ignored):

```bash
mongod --dbpath ./.data/db --bind_ip 127.0.0.1
```

`npm test` doesn't need it: the tests start their own throwaway MongoDB, using the installed `mongod`, and never touch the dev database.
