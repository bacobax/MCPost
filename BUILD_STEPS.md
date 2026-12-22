# MCPost build steps

The order is fixed in [CLAUDE.md](CLAUDE.md). [SPEC.md](SPEC.md) is the source of truth for what each step must do.
Last updated after step 9 (448 Vitest tests).

| Step | What | Status | Commit |
|---|---|---|---|
| 0 | Foundation | done | `e21c722` |
| 1 | Admin | done | `3920391` |
| 2 | Auth (register, login, refresh, logout) | done | `275f6a5` |
| 3 | `/me` + API tokens, real `requireSession` | done | `b9b930d` |
| 4 | `requireApiToken` | done | |
| 5 | Mailboxes (Gmail, Aruba) | done | |
| 6 | Reading mail | done | |
| 7 | Drafts and sending | done | |

| 8 | Threads | done | |
| 9 | Watcher | done | |
| 10 | MCP | todo | |

## Done

### Step 0: foundation
Fastify app and `buildApp`, MongoDB connection (the server won't start if it can't connect), `GET /health`, per-group rate limiting, the shared error format (SPEC §9.1), config validated with zod, and every planned route present as a `501` stub with its behaviour written above the handler.

### Step 1: admin (SPEC §1.1, §1.2, §1.6)
- `requireAdminToken`: SHA-256 of both sides plus `timingSafeEqual`. Any other scheme, an empty or a wrong token gives `401`.
- Invites: create, list, revoke. Users: list, disable or enable. Disabling revokes the user's sessions and API tokens.
- Repositories for invites and users, collection types and indexes.

### Step 2: auth (SPEC §1.2, §1.3)
- Register: the invite is used up in one atomic write and given back if the username is taken.
- Login: argon2id, with a dummy hash so unknown users take the same time.
- Refresh: rotating tokens in a family. Reusing an old token revokes all the user's sessions, and a race guard re-checks the parent token after the insert.
- Logout: revokes the whole family.

### Step 3: `/me` and API tokens (SPEC §1.3, §1.4)
- `requireSession`: checks the JWT, then on every request that the user exists and is enabled and that the session family still has a live refresh token. The admin token gets `403`, API tokens and bad JWTs get `401`.
- `GET /me`, `POST /me/password` (revokes the other sessions; rate-limited after the guard).
- `/me/api-tokens`: list, create (scopes or `llm`/`full` preset, optional expiry), rotate, revoke. Values are shown once and stored as SHA-256 hashes.
- Bruno: a `Sign out` folder that runs last.

### Step 4: `requireApiToken` (SPEC §1.1, §1.4, §1.5)
- Checks, in order: bearer present (401), admin token (403, warning logged without the value), `mcp_` prefix (401, so session JWTs and refresh tokens never work), token found by hash and not revoked or expired (401), user enabled (401), route scope (403 `insufficient_scope` naming the scope).
- A route behind the guard with no `config.scope` is refused, unless it sets `perToolScopes` (`/mcp`, SPEC §8). A forgotten scope fails closed.
- Sets `request.user` and `request.token`; `lastUsedAt` is written at most once a minute, with one conditional update and no in-memory state.
- `request.user`, `session` and `token` are decorated once at the root.

### Step 5: mailboxes, Gmail and Aruba (SPEC §2, §3)
- `POST /mailboxes` accepts `gmail` and `aruba` (Tiscali is refused until its hosts are checked). Hosts are fixed in `src/providers/index.ts`, never taken from a request.
- IMAP and SMTP logins are tested before saving (`src/services/mail-verify.ts`): timeouts, fixed error messages (422 `mailbox_login_failed`, 502 `mail_server_unreachable`), nothing stored on failure. A duplicate address is a 409 before any login.
- App passwords are encrypted with AES-256-GCM (`CREDENTIALS_KEY` is now required), bound to the user and mailbox so a ciphertext can't be moved.
- `GET /mailboxes` (`{ items }`, no credentials) and `DELETE /mailboxes/:id` (404 for another user's). `POST` is rate-limited per user.
- `app.mailboxService.credentials(userId, id)` gives the plain password to the later steps.
- Tests never contact a provider. Whether real Gmail and Aruba accept a login is checked by hand: see the README section *Trying Gmail and Aruba*.

### Step 6: reading mail (SPEC §4)
- `GET /messages` (all INBOXes, failures in `errors`), `GET /mailboxes/:id/messages`, `/latest`, `/:uid`. Read-only unless `markSeen=true`; text only, attachments listed; 10 MB cap.
- `src/services/mail-reader.ts` (imapflow + mailparser, injectable as `mailReader`) and `src/services/messages.ts`.
- Tests use a fake reader plus real parsing; the IMAP FETCH path itself is only checked by hand against a real mailbox (README, Trying Gmail and Aruba).

### Step 7: drafts and sending (SPEC §5)
- Create, list, get, patch, delete drafts; `replyTo` sets In-Reply-To and References; `saveToProvider` APPENDs to the SPECIAL-USE \Drafts folder and PATCH/DELETE keep that copy in step.
- `POST /drafts/:id/send` (`mail:send`, REST only, rate-limited): atomic claim, SMTP with Bcc in the envelope only, then marks sent, removes the provider draft copy and appends to \Sent where the provider doesn't (Aruba).
- Input can't add headers or hidden recipients (plain addresses, one-line subject, 50 recipients, size caps). Removing a mailbox deletes its drafts.
- `mail-writer.ts` is injectable (`mailWriter`). Tests use a fake writer; the real SMTP sender and the renderer run against a local `smtp-server`. IMAP APPEND and deleting the old copy are only checked by hand (README, Trying Gmail and Aruba; Bruno Create draft with `saveToProvider`, Send draft needs `confirmSend: yes`).

### Step 8: threads (SPEC §6.1 to §6.3, §6.5)
- `POST /threads` backfills a conversation from one message, both ancestors and replies (INBOX + Sent; on Gmail, \All with X-GM-THRID plus header links). Never by subject. Already tracked → 200. Rate-limited per user.
- `GET /threads` (filters, `updatedSince`), `GET /threads/:id`, `PATCH` (pause, resume, mark read), `DELETE`. Removing a mailbox removes its threads.
- `src/services/threads.ts` (what belongs together), `src/services/thread-source.ts` (IMAP, injectable as `threadSource`), `src/repositories/threads.ts`.
- Tests use a fake source and a stand-in IMAP client. The real IMAP path is only checked by hand (Bruno Track thread with `trackMessageId`).

### Step 9: watcher (SPEC §6.4, §7)
- One worker per mailbox with an active thread: IMAP IDLE on the inbox (`\All` on Gmail), Sent read on each wake and every `WATCH_POLL_SECONDS`, cursors in `watchState`, reconnect with backoff.
- New mail is matched by ids and Gmail thread id, added once, marks the thread unread and emits `thread.message_added` (no listeners yet).
- `src/services/watcher.ts`, `src/services/watch-source.ts`, `src/repositories/watch-state.ts`, `src/lib/events.ts`. Pause, untrack, mailbox removal and user disable stop it.
- Tests use a fake source and a stand-in IMAP client. It has not been run against Gmail or Aruba: check by hand (track a thread, reply to it, then `GET /threads/:id`).

## Next: step 10, MCP (SPEC §8)
- `POST /mcp` on Streamable HTTP with `@modelcontextprotocol/sdk`, user API token only, scope checked per tool.
- Tools: `list_mailboxes`, `list_messages`, `get_message`, the four draft tools, `track_thread`, `untrack_thread`, `list_threads`, `get_thread`.
- No send tool, no mailbox registration, no token or admin tools. Email content in tool results is marked as untrusted data (SPEC §8.1).
- Try it with `npx @modelcontextprotocol/inspector`; Bruno can't act as an MCP client.

## Checklist for every step

1. Read the SPEC section first.
2. Vitest tests, including a test for any security rule touched.
3. Switch the matching `stub` flags in `test/fixtures.ts`.
4. Switch the Bruno requests from `501` to real statuses (no literal secrets in `.bru` files).
5. Update the status lines in SPEC, README and `CLAUDE.md`.
6. `npm run typecheck`, `npm test`, `graphify update .`.
7. Ask before committing or pushing; stage explicit paths.
