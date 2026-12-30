# MCPost — Specification

Status: draft v0.1 · 2026-12-21

MCPost is a Fastify server that manages email for several users and several mailboxes. It reads mail over **IMAP**, sends over **SMTP**, writes drafts, and actively watches tracked conversation threads. Two interfaces expose it:

- a **REST API**, for people and scripts;
- an **MCP endpoint** (`/mcp`), so an LLM can use the same features as tools, with fewer rights.

---

## 1. Credentials and roles

There are five kinds of credential. Each is accepted only where this table says.

| Credential | Who has it | Where it is accepted | Purpose |
|---|---|---|---|
| **Admin token** ("god token") | The admin only | `/admin/*` only | Create invite codes, manage users |
| **Invite code** | One new user, once | `POST /auth/register` | Single-use, expiring permission to register |
| **Session tokens** (access + refresh) | A logged-in user | `/auth/*`, `/me/*` | Internal: account management only |
| **User API token** | A user, or an LLM acting for that user | REST mail routes and `/mcp` | Day-to-day use of the user's own mail |
| **Upload link** | An LLM, for one file | `POST /uploads` only | Put one file on one draft, once (§5.3) |

### 1.1 Admin token
- Set only through the environment (`ADMIN_TOKEN`). It is never stored in the database, returned in a response or written to a log.
- Compared in constant time.
- **Refused on `/mcp` and on all user routes.** Requests that present it there get `403`.
- No admin action exists as an MCP tool. A hijacked LLM can never reach it.
- Optional: `ADMIN_ROUTES_ENABLED=false` turns `/admin/*` off completely, and `ADMIN_BIND` serves it on a separate local-only listener.

### 1.2 Registration with invite codes
1. The admin calls `POST /admin/invites` with the admin token and gets a single-use code that expires (48 h by default).
2. The new user calls `POST /auth/register` with `{ inviteCode, username, password }`.
3. From then on, the user logs in with username and password.

New users never see the admin token.

Rules:
- **Username:** trimmed and lowercased, then 3–32 characters from `a-z 0-9 . _ -`. Unique, so `Alice` and `alice` are the same user. Login applies the same trimming and lowercasing.
- **Password:** 12–256 characters, stored as an **argon2id** hash (19 MiB, 2 passes by default).
- **Deleting:** the admin can delete an invite for good, whatever its status (`DELETE /admin/invites/:id?permanent=true`), and a user (`DELETE /admin/users/:id`). Deleting a user removes their sessions, API tokens, mailboxes with stored credentials, drafts and tracked threads, stops their watchers and frees the username; nothing changes at the mail providers. A mailbox whose login test finishes after the account was disabled or deleted is not kept.
- **Order:** the invite is checked and used up first, in one atomic write, then the user is created. So someone without a valid invite can't find out which usernames exist, and two registrations racing on one invite can't both succeed. If the username is taken, the invite is given back and stays usable.
- **Errors:** bad, used, revoked or expired invite → `400 invalid_invite`; username taken → `409 username_taken`.

### 1.3 Session tokens (internal)
- `POST /auth/login` returns a **short-lived access token** (JWT, 15 min) and a **refresh token** (opaque, 30 days).
  - **Access token:** HS256, signed with `JWT_SECRET`. Claims: `sub` (user id), `sid` (the session family), `iss: "mcpost"`, `aud: "mcpost:session"`, `iat`, `exp`.
  - **Refresh token:** `rt_…`, stored only as a SHA-256 hash. Each login starts a new **token family**.
  - **Errors:** unknown user or wrong password → `401 invalid_credentials`, with the same message and timing either way. A disabled user with the right password → `403 account_disabled`.
- `POST /auth/refresh` **rotates** the refresh token: the old one stops working, and the new one joins the same family. If an old refresh token is used again, every session of that user is revoked, because the token has been stolen.
  - Two refreshes sent at the same moment with one token count as reuse too: at most one gets tokens, and those are revoked straight away.
  - Unknown, expired or revoked tokens, and tokens of a disabled user, → `401 invalid_refresh_token`.
- `POST /auth/logout` revokes the refresh token's whole family and answers 204, even for an unknown token. The access token stays valid until it expires (at most 15 min); `/me` rejects access tokens whose family was revoked, or whose user is disabled, on every request, so logout, a password change and disabling a user take effect at once.
- **Cookie mode, for browsers.** `login` with `cookie: true` puts the refresh token in a cookie (`mcpost_rt`; `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/auth`, lasting as long as the token) and leaves it out of the response, so page scripts can never read it. `refresh` and `logout` with the body `{ "cookie": true }` use that cookie; `refresh` replaces it and `logout` clears it. API clients keep sending `refreshToken` in the body. The web app must send one refresh at a time, also across tabs, because a double use counts as reuse.
- Session tokens are only for account management (`/me/*`): changing the password and managing API tokens. **They can't call mail routes or `/mcp`.**
- `/me/*` accepts only an access token. The admin token gets `403` (§1.1); an API token, a refresh token, a forged, expired or malformed JWT, or no token gets `401`. On every request the user must exist and be enabled, and the token's session family must still have a live refresh token.
- `POST /me/password` needs the current password (wrong → `401 invalid_credentials`) and a new one that follows the register rule (12–256 characters). It revokes every **other** session of the user and keeps the caller's. API tokens are not touched. It is rate-limited like `/auth/*`, because a stolen access token could otherwise be used to guess the current password.

### 1.4 User API tokens
- Created by the user from their account (`POST /me/api-tokens`), with a name, scopes and an optional expiry date.
- Format: `mcp_<random>`. The full value is shown **once** and stored only as a SHA-256 hash.
- A user can hold several: one for their own scripts, one per LLM client, and so on. Each can be listed, rotated (`POST /me/api-tokens/:id/rotate`) or revoked.
- **An API token can't create, rotate or revoke API tokens.** Only a session can, so an LLM can't give itself more rights.
- **Create:** `name` (1–64 characters), exactly one of `scopes` (a non-empty list from the table below) or `preset` (`llm` or `full`), and an optional `expiresAt` that must be in the future. The response is the only time the value is shown. `prefix` (the first characters of the token) is what the list shows to tell tokens apart.
- **Sending:** `sendTo` says who the token may send mail to: `none` (default), `approved` or `anyone` (§5.5). It is chosen by the user at creation and can't be changed; anything but `none` needs `drafts:write`, else `400`. No preset sets it.
- **Rotate:** replaces the value in one atomic write, so the old value stops working at once; name, scopes, `sendTo` and expiry stay and `lastUsedAt` resets. A revoked or expired token can't be rotated (`404`), so rotation never brings a revoked token back. Neither can the token of a connected app (`404`): the app renews it itself (§1.8).
- **Revoke:** idempotent (`204` again for a revoked token). Revoked tokens stay in the list with their `revokedAt`.
- Another user's token always answers `404` (§1.5).

**What the API token guard checks** (mail routes and `/mcp`), in order; the first failure answers:
1. `Authorization: Bearer …` is present, else `401`.
2. The value is the admin token → `403` (§1.1), and a warning is logged without the value.
3. The value starts with `mcp_`, else `401`. Session access tokens and refresh tokens never work here.
4. A token with that hash exists and is neither revoked nor expired, else `401`. The token of an app connected with OAuth works on `/mcp` only, else `401` (§1.8).
5. Its user exists and is enabled, else `401`.
6. The route's scope is among the token's scopes, else `403 insufficient_scope` (the response names the scope). A route that declares no scope is refused, so a forgotten scope can't leave a route open to every token. `/mcp` is the one exception: it checks scopes per tool (§8).
7. On a route that sends mail, the token's `sendTo` is not `none`, else `403 send_not_allowed`.

`lastUsedAt` is set when a request passes, at most once a minute per token.

**Scopes**

| Scope | Allows |
|---|---|
| `mail:read` | List and read messages |
| `drafts:write` | Create, edit and delete drafts |
| `threads:read` | Read tracked threads |
| `threads:write` | Track and untrack threads |
| `mailboxes:write` | Register and remove mailboxes |
| `mail:organize` | Mark read or unread, archive, move and trash (§4.3) |
| `contacts:read` | List and search contacts (§5.4) |
| `contacts:write` | Save and delete contacts |

The **LLM preset** gives `mail:read`, `drafts:write`, `threads:read`, `threads:write`, `contacts:read` and `contacts:write`. It leaves out `mailboxes:write` and `mail:organize`: an assistant gets to change existing mail only if the user gives it that scope.

**No scope allows sending.** That is `sendTo` (§5.5), kept apart so that no list of scopes and no preset can include it by accident. Tokens from before it existed can't send. A `mail:send` scope existed earlier; a stored token that still lists it keeps working without it.

### 1.5 Ownership
Every mailbox, draft and thread has a `userId`. Every query is filtered by the caller's `userId`. If a resource belongs to someone else, the server answers `404`, not `403`, so it doesn't reveal that the resource exists.

The one exception is the admin, who can see for each user (`GET /admin/users/:id`) the mailbox addresses, the API tokens' names, scopes, `sendTo` and dates, and how many drafts and tracked threads there are. Never a credential, a token value or any mail.

### 1.6 Admin, auth and account endpoints

| Endpoint | Credential | Purpose |
|---|---|---|
| `POST /admin/invites` | Admin token | Create an invite code (shown once) |
| `GET /admin/invites` | Admin token | List invites and their status, never the codes |
| `DELETE /admin/invites/:id` | Admin token | Revoke an unused invite; `?permanent=true` deletes any invite |
| `GET /admin/users` | Admin token | List users |
| `GET /admin/users/:id` | Admin token | One user with their mailboxes and API tokens (§1.5) |
| `DELETE /admin/users/:id` | Admin token | Delete a user and everything stored for them |
| `PATCH /admin/users/:id` | Admin token | Disable or enable a user. Disabling revokes their sessions and API tokens. |
| `POST /auth/register` | Invite code | Create an account |
| `POST /auth/login` | Username + password | Get session tokens |
| `POST /auth/refresh` | Refresh token | Rotate the session tokens |
| `POST /auth/logout` | Refresh token | End the session |
| `GET /me` | Session | Profile |
| `POST /me/password` | Session | Change password; revokes the user's other sessions |
| `GET`, `POST /me/api-tokens` | Session | List or create API tokens (list: `{ "items": […] }`) |
| `POST /me/api-tokens/:id/rotate` | Session | Replace a token's value |
| `DELETE /me/api-tokens/:id` | Session | Revoke a token, or disconnect an app |
| `POST /me/oauth/request` | Session | Who is asking to be connected (§1.8) |
| `POST /me/oauth/approve` | Session | Connect the app, with the chosen rights (§1.8) |
| `GET /.well-known/oauth-protected-resource`, `…/mcp` | Public | Where to log in for `/mcp` (§1.8) |
| `GET /.well-known/oauth-authorization-server` | Public | How to log in (§1.8) |
| `GET /oauth/authorize` | Public | Opens the consent screen (§1.8) |
| `POST /oauth/token` | One-time code or refresh token | Get or renew an app's token (§1.8) |
| `POST /me/drafts/:id/send` | Session | Send a draft: the user's approval (§5) |
| `GET`, `POST /me/recipients`, `DELETE /me/recipients/:id` | Session | The recipients that tokens may send to (§5.5) |
| `GET /me/send-log` | Session | What the user's tokens sent (§5.5) |

The request and response shapes are documented above each handler in `src/routes/`.

Conventions for all routes:
- Resource ids are 24-character hex strings (MongoDB ObjectIds). A malformed id gives `400 validation_failed`; an unknown one gives `404 not_found`.
- List endpoints return `{ "items": [...] }`.
- Dates are ISO 8601 strings in UTC.

### 1.7 Web app
A browser front end (`web/`, React, built with Vite) served by the same process under `/app/`; `/` redirects there. Same origin, so no CORS. It uses only the public API, with no rights of its own.

- **Tokens.** The refresh token stays in the `HttpOnly` cookie (§1.3). The access token is kept in memory.
- **Mail routes** need an API token (§1.4), so after sign-in the app creates one for the tab: name `Web app`, every scope, `sendTo: none`, expiring after 12 hours. The value is kept in memory only; the browser stores its id, to rotate it after a reload. Sign-out revokes the web tokens of that browser **before** `/auth/logout`, because `/me` refuses afterwards.
- **Sending** uses the session, not that token (§5). Drafts an assistant has asked to send come first in the Drafts screen, and their number is shown on the navigation of every screen and in the tab title. Before anything is sent the app shows the sending address, every recipient including Bcc, the subject, the whole text and the attached files, and sends the revision that was shown. A waiting draft opens straight on that review; sending still takes two clicks, and the second is not where the first was.
- **Admin screen** (`/app/#/admin`): the admin token is typed in, kept in memory only and forgotten on reload. It needs `ADMIN_ROUTES_ENABLED`.
- **Inbox** works like a desktop mail client: the messages grouped by mailbox address, with a filter for each mailbox, and the open message. Each row shows the start of the text. It loads the newest 30 messages of each mailbox separately, so a busy or failing mailbox doesn't hide another. The filter box searches only what is loaded. Only INBOX is shown. Opening a message doesn't mark it read.
- **Organising** (§4.3): the open message can be marked read or unread, archived or moved to Trash, never deleted for good. Archive and Trash offer Undo when the server says where the message went.
- **Contacts** (§5.4): lists, searches, adds, changes and deletes them, and approves one as a recipient (§5.5).
- **API access:** creating a token includes who it may send to, with a warning for `anyone`. The approved recipients and what tokens sent are listed there (§5.5).
- **Connecting an app** (`/app/#/authorize?…`, §1.8), also through signing in: who asks, where the browser goes next, and the same choices as for a new token. Connected apps are listed with the tokens, without Rotate.
- **Keyboard:** `j` / `k` and the arrows move through the inbox, `/` goes to the filter box. None of these act while text is being typed.
- **Narrow windows** show the navigation as icons; on phones it is a row of tabs, and Inbox, Tracked and Drafts show either the list or one item.
- **Admin screen** lists users and invites with status filters and optional grouping, shows one user's mailboxes and tokens (§1.5), and can delete both for good (§1.2). Deleting a user asks for the username.
- `/app/#/drafts/<id>` opens that draft, also through signing in. The MCP tools hand it out (§8). If the draft isn't there the app says so and opens no other. It carries no credential and does nothing by itself.
- **Language:** Italian, whatever the browser asks for, until the user picks English with the `IT` / `EN` switch: in the sidebar, on the sign-in, admin and consent screens, and on phones at the top of Contacts, Mailboxes and API access. The choice is stored in that browser and keeps what is being typed. Dates and numbers follow it. The API and MCP stay in English; the app translates server errors by their code (§9.1), and shows an unknown one as it came.
- Dark theme only.
- Email content is shown as text, never as HTML (§8.1). The pages are sent with a Content-Security-Policy that allows only this origin, so no inline script and no framing.
- Routing uses the URL fragment (`/app/#/drafts`), because the API owns the plain paths.

### 1.8 Connecting apps with OAuth
Some MCP clients, ChatGPT among them, don't take a token: they send the user to log in. MCPost is its own OAuth 2.1 authorization server for that, following the MCP authorization spec. Tokens made by hand (§1.4) keep working as before.

**A connected app is an API token** (§1.4) that was not copied by hand: same scopes, `sendTo` (§5.5), optional expiry, list, revocation, send log and limits. The differences: its value lasts an hour and the app renews it, it works on **`/mcp` only**, and `appHost` in the list says which app it is.

**The way in:**
1. `/mcp` without a valid token answers `401` with `WWW-Authenticate: Bearer resource_metadata="…"`. That document names the authorization server, and `/.well-known/oauth-authorization-server` its endpoints.
2. The app opens `GET /oauth/authorize` in the user's browser. It checks and fetches nothing: it redirects to the web app's consent screen, where the user signs in if needed. Only a signed-in user can make the server load an app's description.
3. The user sees the app and chooses its scopes, `sendTo` and expiry, with the LLM preset ticked at first and `sendTo: none`. **Only this choice counts:** the `scope` the app asks for is ignored, and the token response says what was given. `POST /me/oauth/approve` needs a session, so no token can connect an app or widen its own rights.
4. The browser goes back to the app with a code (`mcc_…`), `state` and `iss` (RFC 9207). Deny goes back with `access_denied`.
5. The app exchanges the code at `POST /oauth/token` for an access token (`mcp_…`, 1 hour) and a refresh token (`mcr_…`).

**Who the app is.** Its `client_id` is an `https` address of a JSON document that names it and lists its redirect addresses (Client ID Metadata Document). There is no registration of clients, dynamic or by hand, and no client secret: apps are public clients with PKCE.
- Anyone can publish such a document with any name in it, so the name is always shown with the host of the address, which can't be made up. Invisible and direction-changing characters are taken out.
- The document must repeat its own address as `client_id` and allow `none` as authentication method (ChatGPT prefers a signed key and lists `none` too).
- **Loading it can't reach inside the network:** `https` on the standard port, a host name rather than an IP address, every address it resolves to public, the connection made to the address that was checked, no redirects, 5 seconds, 32 KB. A failure gives no reason. It is loaded twice per connection, and not at `/oauth/token`.
- `redirect_uri` must be listed exactly. Only for a program on the user's computer (`http` to `127.0.0.1`, `[::1]` or `localhost`) may the port differ (RFC 8252). Any program there could pretend to be that app, so the consent screen warns. Until the address is known to be the app's, nothing is sent there: other errors carry `redirectTo`, this one doesn't.

**Codes and tokens:**
- A code works once, for 60 seconds, for the app and redirect address it was made for, with the PKCE verifier (S256 only). A wrong verifier doesn't use it up.
- Each renewal replaces both tokens; the old access token stops at once. The rights never change. A refresh token lasts `REFRESH_TOKEN_TTL_DAYS`, counted again at each renewal: an app left alone longer has to be connected again. Nothing outlives the expiry the user set.
- **A code or refresh token used twice ends the connection**, because one of the two may be a thief. That includes two requests at the same moment. Other connections and the user's sessions are not touched.
- To change the rights, disconnect the app and connect it again.
- `resource`, when given, must be `<PUBLIC_URL>/mcp`. Only hashes of codes and tokens are stored.

**Address.** `PUBLIC_URL` is the issuer; it never comes from the request. Without it, Vercel's production address is used, or `http://localhost:<PORT>` outside production; otherwise OAuth is off: its routes don't exist and `/mcp` answers a plain `Bearer`. The web app must be built, since it holds the consent screen.

Errors of `/oauth/token` have the usual shape (§9.1) plus `error_description`, with the codes of RFC 6749.

---

## 2. Mail providers

Each provider is an adapter that implements one interface:

```ts
interface MailProvider {
  id: 'gmail' | 'aruba' | 'icloud' | 'tiscali';
  imap: { host: string; port: number; secure: boolean };
  smtp: { host: string; port: number; secure: boolean; requireTLS?: boolean }; // requireTLS: STARTTLS or nothing
  auth: 'app-password';
  imapUser(address: string): string; // SMTP always takes the full address
  threadIdFor?(msg: FetchedMessage): string | undefined; // e.g. Gmail X-GM-THRID
  // watchFolders(provider, specialFolders): the folders the watcher reads, the last one with IDLE (§6.4)
}
```

| Provider | IMAP | SMTP | Notes |
|---|---|---|---|
| Gmail | `imap.gmail.com:993` TLS | `smtp.gmail.com:465` TLS | App password (needs 2-step verification on the account). The `X-GM-THRID` extension gives native thread IDs. |
| Aruba | `imaps.aruba.it:993` TLS | `smtps.aruba.it:465` TLS | Mailbox password |
| iCloud | `imap.mail.me.com:993` TLS | `smtp.mail.me.com:587` STARTTLS (required) | App-specific password (needs two-factor authentication on the Apple Account). The IMAP user name of an `@icloud.com`, `@me.com` or `@mac.com` address is the part before the `@`. A copy of sent mail is appended to Sent. Custom domains are untested. |
| Tiscali | *planned* | *planned* | Hosts still to be checked |

Special folders such as Drafts and Sent are found through **IMAP SPECIAL-USE** (`\Drafts`, `\Sent`, `\All`), because names differ (`[Gmail]/Drafts`, `Bozze`, …). The code never names a folder itself; where a server flags none, the IMAP library recognises the usual names (iCloud's `Sent Messages` and `Deleted Messages`).

---

## 3. Mailboxes

- `POST /mailboxes` with `{ provider, address, appPassword, label? }` (scope `mailboxes:write`). `provider` is `gmail`, `aruba` or `icloud`; `tiscali` is planned and refused for now.
  - The server connects to the provider's own IMAP and SMTP hosts from §2. The request can't name a host.
  - The address is trimmed and lowercased, and is the user name for both logins (except iCloud's IMAP, §2). Its domain isn't checked against the provider: Google Workspace and Aruba both host custom domains. Gmail app passwords may be typed with the spaces Google shows, and stray spaces are dropped from iCloud's too (its hyphens stay); Aruba passwords are used exactly as typed.
  - The server **tests the IMAP and SMTP logins** before saving, with timeouts. A failed login stores nothing. Login refused → `422 mailbox_login_failed`; provider unreachable → `502 mail_server_unreachable`; both name the `protocol` (`imap` or `smtp`). The messages are fixed text: the provider's own wording is never passed on or logged.
  - A user can register an address once (any provider): a second try is `409 mailbox_exists`, checked before any login. The same address can belong to different users.
  - Rate-limited per user (same limit as `/auth/*`), because the endpoint makes the server try passwords at the provider.
- The app password is encrypted at rest with **AES-256-GCM**. The key comes from `CREDENTIALS_KEY` in the environment (required; 32 random bytes, base64). Each value uses a new random IV, and is bound to its user and mailbox, so a ciphertext copied to another record doesn't decrypt. It is never returned or logged.
- `GET /mailboxes` (scope `mail:read`) lists the caller's mailboxes as `{ "items": […] }`, never with credentials. `watching` is `true` while the watcher holds a connection to the mailbox (§6.4).
- `DELETE /mailboxes/:id` (scope `mailboxes:write`) removes the mailbox and its stored credentials. Another user's mailbox is `404`. Its drafts (the local copies) and tracked threads are deleted too, and its watcher stops.

---

## 4. Reading mail

| Endpoint | Description |
|---|---|
| `GET /messages?limit=N&unread=true` | Latest N messages, or unread only, **across all the user's mailboxes**, newest first |
| `GET /mailboxes/:id/messages?limit=N&unread=true&folder=INBOX` | The same, for one mailbox |
| `GET /mailboxes/:id/messages/latest` | The single latest message |
| `GET /mailboxes/:id/messages/:uid?folder=INBOX` | One message in full: headers, text body, attachment list |
| `POST /messages/search` | The newest messages that match, in one mailbox or all of them (§4.1) |
| `POST /messages/batch` | Up to 20 messages in full, in one call (§4.2) |
| `GET /mailboxes/:id/messages/:uid/conversation?folder=INBOX&limit=N` | The whole exchange around one message, without tracking it (§4.2) |
| `GET /mailboxes/:id/folders` | The folders that hold messages: `{ items: [{ path, name, specialUse }] }` |

- Reading does **not** mark a message as seen, unless the request sets `markSeen=true`.
- Bodies are parsed to plain text, with HTML converted to text (cut at 200,000 characters). Attachments are listed by `index`, name, type and size; their content is fetched one at a time (§4.4). A message over 10 MB is not downloaded whole: only its headers and text parts are read (1 MB per part), and attachments are described from the server's structure, so their size is approximate.
- A message in a list or a search result has a `preview`: up to 200 characters from the start of its text, without quoted lines. It is empty when the start of the body holds no text.
- A uid means something only together with its mailbox and folder.
- Scope `mail:read`. `limit` is 1 to 100 (default 20), `folder` defaults to `INBOX`, a bad value is `400`. Every message carries its `mailboxId`.
- `GET /messages` reads each mailbox's INBOX in parallel. A mailbox that fails goes into `errors: [{ mailboxId, error }]` (an error code only) and the call still answers `200`.
- `GET /mailboxes/:id/messages/latest` is the newest INBOX message in full; an empty INBOX is `404`. An unknown uid is `404`; another user's mailbox is `404` before any connection is made.
- The stored login is used for each request. The provider refusing it is `422 mailbox_login_failed` (register the mailbox again), an unreachable server `502 mail_server_unreachable`, a missing folder `404 folder_not_found`. The provider's own wording is never passed on.
- Reading is read-only on the server: a read-only IMAP lock, and `BODY.PEEK`. Only `markSeen=true` opens it read-write and adds `\Seen`.
- Message text is untrusted input (§8.1): API clients and MCP tools must treat it as data.

### 4.1 Search
`POST /messages/search` with `{ mailboxId?, folder?, query?, from?, to?, subject?, since?, before?, unread?, limit? }`. It is a `POST` so that what is searched for stays out of request logs.
- `query`: every word must appear in the message (headers or text); `"a phrase"` in quotes counts as one. At most 10. `from`, `to` (not Cc) and `subject` match a part of that header. `since` is included, `before` is not; both are `YYYY-MM-DD`, by the day the server received the message. Every text is one line of at most 200 characters.
- With no criteria, the newest messages. `limit` 1 to 50 (default 20).
- **Newest, not best:** IMAP gives no relevance score, so the result is the newest matches by the day the server received them, plus `total`, the number of matches in the folders searched. In a folder with more than 1,000 matches, only the 1,000 filed last are compared.
- `folder` needs `mailboxId`. Without a folder: on Gmail, All Mail (which leaves out Spam and Trash); elsewhere every folder except `\Drafts`, `\Trash` and `\Junk`, INBOX and Sent first. Drafts are left out. At most 40 folders, and none is started after 20 seconds; `truncated: true` says that not everything was searched, also when one folder could not be. A connection lost after something was found returns it (without previews), `truncated`.
- Without `mailboxId`, every mailbox. One that fails lands in `errors: [{ mailboxId, error }]`; `total` and `truncated` cover the others.
- The same message in two folders is returned once (`total` counts both).

### 4.2 Batch read and conversation
- `POST /messages/batch` with `{ messages: [{ mailboxId, folder, uid }] }`, 1 to 20. One login per mailbox. `items` come in the order asked; what could not be read is in `errors: [{ mailboxId, folder, uid, error }]` (`not_found`, `folder_not_found`, or the mailbox's error). Never marks a message read.
- The conversation is found as in §6.2 (the message's own folder is searched besides INBOX and Sent). `limit` 1 to 100 (default 30): the newest, always with the one asked about. A message without a usable Message-ID comes back alone. `{ mailboxId, subject, participants, total, messages }`, oldest first. Nothing is stored and no watcher starts.
- Search, batch and conversation share a rate limit per user (`RATE_LIMIT_MAIL_MAX`, default 60 per window), for REST and MCP together.

### 4.3 Organising
`POST /messages/organize` with `{ action, messages: [{ mailboxId, folder, uid }], to? }`, 1 to 50 messages, scope `mail:organize` (not in the LLM preset). Actions: `mark_read`, `mark_unread`, `archive`, `move` (with `to`, a folder of the same mailbox) and `trash`. Same rate limit as above.
- **Nothing is deleted for good.** `trash` moves to the `\Trash` folder. A server with neither `MOVE` nor `UIDPLUS` is refused (`422 move_not_supported`): emulating a move there would expunge every message flagged `\Deleted`.
- `archive` moves to the `\Archive` folder; without one, `422 folder_not_found`. On Gmail it takes the message out of INBOX (also when it was named from All Mail); a message not in INBOX is left as it is.
- Folders are found by SPECIAL-USE (§2). On Gmail, moving a message out of All Mail adds the label; it stays in All Mail.
- `{ items: [{ …, newFolder, newUid }], errors: [{ mailboxId, folder, uid, error }] }` (`not_found`, `folder_not_found`, `refused`). `newUid` is null when the server does not report it. With one mailbox its error is the answer; with several, it is reported per message. A mailbox that is not the caller's is `404` and nothing is changed anywhere.

---

### 4.4 Attachments of an email
`GET /mailboxes/:id/messages/:uid/attachments/:index?folder=`, scope `mail:read`, same rate limit. The bytes always come as a download (`Content-Disposition: attachment`, `nosniff`, a sandbox CSP): they are whatever a sender put there. Over 10 MB → `413 attachment_too_large`. In a message over 10 MB only the part asked for is fetched. A host may cap responses lower: on Vercel, downloads over about 4.5 MB fail (this and §5.2).

## 5. Drafts

`POST /mailboxes/:id/drafts`:

```json
{
  "to": ["a@x.it"], "cc": [], "bcc": [],
  "subject": "…", "text": "…",
  "replyTo": { "messageId": "<…>" },
  "saveToProvider": true
}
```

- The draft is always stored in MCPost and **returned as ready-to-copy text**: headers plus body.
- With `saveToProvider: true`, the server also runs **IMAP `APPEND`** to the mailbox's `\Drafts` folder with the `\Draft` flag. The draft then appears in the provider's webmail, where a person can review and send it.
- A mailbox removed while a draft is being created is `404`: no draft is stored, and a copy already appended to `\Drafts` is removed (best effort).
- With `replyTo`, the server sets `In-Reply-To` and `References`, so the draft joins the right conversation when it is sent.
- `GET /drafts`, `GET /drafts/:id`, `PATCH /drafts/:id`, `DELETE /drafts/:id`. Changing a draft also replaces the copy in the provider's Drafts folder.
- `POST /me/drafts/:id/send` with `{ rev }` sends over SMTP, then saves a copy to `\Sent` unless the provider does that itself, as Gmail does. It takes the user's **login session**. A token can send only if the user gave it that right (§5.5).
- `POST` and `DELETE /drafts/:id/send-request` ask for a draft to be sent, and withdraw the request.

**By default LLMs only draft and ask:** the person who reads the draft and presses Send is the approval. The user can let a token send by itself (§5.5). A client that already holds the user's password, or drives a browser where the user is signed in, is outside what the server can prevent.

Details (scope `drafts:write` for everything but sending):
- **Input is checked so no field can add a header line or a hidden recipient.** Addresses are plain `user@host` (no display names), at most 254 characters, at least one in `to`, at most 50 recipients in all; the subject is one line of at most 500 characters; the text at most 200,000. Anything else is `400`. `replyTo.messageId` must look like `<id@host>`.
- From is always the mailbox's address. The draft gets its own Message-ID when it is created; the copy at the provider and the message that is sent carry the same one.
- `replyTo`: In-Reply-To is that Message-ID. References is the original's own References plus that Message-ID when the message is found in INBOX, otherwise just that Message-ID.
- The provider is written first, then the database, so a provider failure (`502`, or `422 folder_not_found` if there is no `\Drafts` folder) stores nothing. The folder is found by IMAP SPECIAL-USE (§2).
- Every draft has a revision `rev`, which goes up with each change. `PATCH` may give the `rev` it was made from, and sending must: a draft that changed since is `409 draft_changed`, and nothing is written or sent. Two edits from one revision can't both win.
- `sendRequestedAt` marks a draft that waits for the user. Asking changes nothing else; any change of content, sending, or withdrawing clears it.
- `PATCH` replaces the provider copy: the new one is appended, then the old one is deleted, but only if the folder's UIDVALIDITY is still the stored one. A sent draft, or one being sent, is `409 draft_not_editable`.
- `DELETE` also removes the provider copy; if the provider can't be reached the draft is still deleted here and a warning is logged. Removing a mailbox deletes its drafts here (not the provider's copies).
- **Sending:** the draft is claimed with one atomic write (`draft` → `sending`, at the revision given), so two requests can't both send and nothing unread goes out; the loser gets `409 draft_not_sendable`. A claim older than five minutes counts as abandoned. The message goes over SMTP to to, cc and bcc (Bcc travels in the envelope only, never as a header). A provider that refuses the recipients is `422 send_rejected`, the login `422 mailbox_login_failed`, an unreachable server `502`; in all three the draft stays a draft. After sending the draft is marked sent, then the provider's draft copy is removed and, for providers that don't file it themselves (Aruba and iCloud, not Gmail), a copy is appended to `\Sent`. Those clean-up steps are best effort and never turn a sent message into an error.
- **No answer:** when the connection is lost or times out after login, the message may have gone out: `502 send_unconfirmed`. The draft stays a draft with `sendUncertain: true` (also after a server died while sending), and the app says to check Sent before retrying.
- `POST /me/drafts/:id/send` is rate-limited per user (same limit as `/auth/*`).
- Another user's draft or mailbox is `404`, and no provider is contacted.

### 5.1 Reply and forward
`POST /mailboxes/:id/messages/:uid/reply` with `{ folder?, text, all?, saveToProvider? }` and `…/forward` with `{ folder?, to, cc?, bcc?, text?, saveToProvider?, includeAttachments? }` write a draft from one message. They need `drafts:write` **and** `mail:read` (the draft quotes the message), count against the read limit (§4), and send nothing.
- **Reply:** to the Reply-To, else From; `all` adds the other To and Cc in Cc. The mailbox's own address is left out. A reply to one's own sent message goes to its recipients. Addresses that are not plain `user@host` are left out and returned in `skippedAddresses`; with nobody left, `422 no_reply_address`; more than 50, `400`.
- When Reply-To gives an address that is not the sender's, the draft has `replyToDiffers: true` and the app warns before sending: anyone can set that header.
- Subject gets `Re: ` or `Fwd: ` once; the original is quoted below the text (`>` lines, or a forwarded header block), cut to the 200,000-character limit. In-Reply-To and References come from the original itself.
- **Forward:** its attached files are copied onto the draft, as many as fit (§5.2); `includeAttachments: false` leaves them out. `attachmentsOmitted` says how many are not there.
- Subject and addresses taken from the email are checked like typed ones; header text is kept to one line.

---

### 5.2 Attachments on a draft
| Method and path | Does | Scope |
|---|---|---|
| `POST /drafts/:id/attachments` | Upload `{ filename, contentType?, contentBase64, rev? }` | `drafts:write` |
| `POST /drafts/:id/attachments/from-message` | Copy `{ mailboxId, folder, uid, index, rev? }` from an email | `drafts:write` and `mail:read` |
| `GET /drafts/:id/attachments/:attachmentId` | Download | `drafts:write` |
| `DELETE /drafts/:id/attachments/:attachmentId?rev=` | Remove | `drafts:write` |

- At most 20 files and 10 MB per draft (`413 attachments_too_large`). Uploads and copies share the read rate limit. A host may cap a request body lower (Vercel: 4.5 MB, so about 3 MB of file per upload).
- The bytes are copied when attached, so what the user approves is what is sent. Adding or removing a file raises `rev` and withdraws a send request, like any edit. The web app lists every file's name, type and size before sending, and lets the user download it.
- A file name is one line without a path; names and types taken from mail are cleaned before use.
- The bytes are kept apart from the draft (`draftFiles`) and go when the draft is sent or deleted, and with its mailbox or user. A sent draft still lists its files, but downloading one is `404`. A copy in the provider's `\Drafts` includes them; `rendered` doesn't.

### 5.3 Upload links
A model can't type out a PDF, so a file on the user's computer reaches a draft through a one-time link: the MCP tool `create_upload_link` makes it, and whatever can run a command sends the bytes to `POST /uploads`.

- The link's secret (`upl_…`) goes in `Authorization: Bearer`, never in the address, which ends up in logs. Only its SHA-256 is stored.
- It adds one file, under the name given when it was made, to one draft. It works once, for 10 minutes, and reads nothing. Revoking or rotating the API token that made it ends it, and so does disabling the user.
- The body is the file, whatever its `Content-Type` says. 201: `{ draftId, rev, size }`. An empty body is `400 empty_file` and leaves the link usable; a used, expired or unknown link is `401`; otherwise the limits and answers of §5.2. Requests are rate-limited per IP.
- It gives a token holder nothing they didn't have: `attach_file` and the REST upload already add files. The user still sees every file before sending (§5).
- It needs a client that can run a command and reach the server. Otherwise the user adds the file in the web app, through the draft's link.

---

### 5.4 Contacts
An address book per user, `name → email`, so a person can be named instead of typed out.

| Endpoint | Scope | Purpose |
|---|---|---|
| `GET /contacts?query=&limit=` | `contacts:read` | `{ items, total }`, by name. `query` is part of a name or address; `limit` 1–200, default 50 |
| `PUT /contacts` `{ name, email }` | `contacts:write` | Save: `201` for a new name, `200` when that name gets this address |
| `DELETE /contacts/:id` | `contacts:write` | `204` |

- A contact is `{ id, name, email, approved, createdAt, updatedAt }`; `approved` says whether the address is an approved recipient (§5.5). Saving also returns `created`, and `previousEmail` when it replaced another address, else `null`.
- **One entry per name.** Capitals and extra spaces don't make another name; one address can have several (a nickname and a full name). To rename, save the new name and delete the old one.
- `name` is 1–100 characters on one line, without control or invisible characters (the joiners some scripts and emoji need are allowed, but don't make another name). `email` is a plain `user@host`, as in a draft, stored in lowercase.
- At most 1000 per user: a new name is then `409 contact_limit`.
- **A contact gives no permission.** A token can write contacts, so they must never decide who mail can go to. A draft takes addresses, never names, so whoever approves it sees where it really goes.
- An email can announce a false new address for someone. The MCP tools tell the model to save only what the user said or agreed to, and to report an address it replaced; names and addresses come back marked as untrusted (§8.1), because they may have been copied from mail.
- Asked to collect contacts from mail, the model is told to pick only people the user really corresponds with (starting from Sent, leaving out newsletters, automatic senders and one-offs), one entry per person, and to show the list before saving. This is guidance in the MCP tool text; the server doesn't check it.
- Deleting a user deletes their contacts.

### 5.5 Sending with a token
When creating a token the user chooses who it may send to:

| `sendTo` | The token |
|---|---|
| `none` (default) | can't send: it drafts, and asks with a send request |
| `approved` | sends without asking, only to recipients the user approved |
| `anyone` | sends without asking, to any address |

**This is a standing permission.** The server can't tell a person's yes from a model deciding to say it, so what follows doesn't rely on the model behaving.

- `POST /drafts/:id/send` with `{ rev }`, scope `drafts:write`; over MCP `send_draft`. It sends a stored draft at the revision that was read, like the session route, and answers `{ id, status: "sent", messageId }`. There is no way to write and send in one call.
- **Approved recipients** are addresses in a list of their own: `GET /me/recipients`, `POST /me/recipients` `{ email }` (`201`, or `200` if already there; at most 1000, then `409 recipient_limit`), `DELETE /me/recipients/:id`. **Session only**, so an assistant can't approve who it writes to, whatever an email talks it into. Every address in To, Cc and Bcc must be on it, ignoring capitals; otherwise nothing is sent: `403 recipient_not_approved` with `recipients`. Contacts (§5.4) don't count, they only show `approved`.
- **Limits**, per user and for all their tokens together: the rate of `/auth/*` per minute (its own counter, so tokens can't use up the user's sends), and `TOKEN_SENDS_PER_DAY` messages per UTC day (default 20, 0 = no token sends), then `429 send_limit`. The daily count is in the database, so it holds across processes and restarts. Every attempt that reaches the provider counts.
- **Record:** each message a token sends is written down before it leaves, and nothing is sent if that fails: token, sender, recipients, subject, file names, time and `outcome` (`sent`, `failed`, or `unknown`). `GET /me/send-log?limit=` (session only, newest first) lists it. It is separate from the draft, which the token could delete.
- **No answer from the provider:** a program would simply retry and send twice. So after `send_unconfirmed`, or a server that died while sending, no token can send that draft again, edited or not: `409`. The user can.
- What `anyone` can't prevent: an email that fools a model able to read mail and send it could get private mail sent to a stranger, up to the daily limit. The app says so when the choice is made. With `approved` the message can still be wrong, but only reaches people the user chose.

## 6. Thread tracking

### 6.1 Concept
A **thread** is a whole conversation. The user flags any one message: the first message or any reply. The server then tracks the conversation that message belongs to.

### 6.2 Tracking a thread
`POST /threads` with `{ mailboxId, messageId }`:
1. Fetch the flagged message.
2. **Backfill**: follow its `References` and `In-Reply-To` headers. Search the inbox and Sent, or on Gmail `\All`, for every related `Message-ID`. On Gmail, fetch by `X-GM-THRID` instead.
3. Store the thread and its messages in date order.

Details:
- `messageId` is `<id@host>`, without spaces, quotes or backslashes (it goes into an IMAP search); anything else is `400`. Scope `threads:write`. Rate-limited per user (same limit as `/auth/*`), because a backfill is several searches and downloads at the provider.
- The backfill goes **both ways**: ancestors (the flagged message's `References` and `In-Reply-To`) and replies (messages that reference an id already in the conversation), repeated until nothing new turns up. Every match is compared exactly, because IMAP header search also matches substrings. Drafts are left out.
- On Gmail the conversation is everything in `\All` with the flagged message's `X-GM-THRID`, **plus** whatever the header search finds there from those messages: Gmail can file a reply under another thread id (a changed subject, say), and §6.3 counts both links. If Gmail refuses the header search, the thread-id result is kept. If All Mail is hidden from IMAP, the header search over INBOX and Sent is used instead. Other folders (Archive, custom ones) aren't searched.
- At most 200 messages are stored (the flagged one always among them), each with at most 50,000 characters of plain text; attachments aren't stored. A message in both INBOX and Sent counts once.
- A conversation is **already tracked** when the Message-ID (or any id found during the backfill, or the Gmail thread id) is in a thread of that mailbox: `200` with that thread, unchanged. A new message is added by the watcher (§6.4), not by tracking again. The same conversation in two mailboxes is two threads.
- A flagged message that isn't found is `404`, even if replies to it are. Provider failures are `422` / `502` as when reading. A mailbox removed while its backfill is running is also `404`. In all these cases nothing is stored.

### 6.3 Matching rule
A new message belongs to a tracked thread when:
- its `Message-ID`, `In-Reply-To` or any `References` ID is already known in that thread; **or**
- on Gmail, its `X-GM-THRID` equals the thread's.

There is no matching by subject line, because that gives too many false matches.

### 6.4 Watcher (active)
- One long-lived **IMAP IDLE** connection for each mailbox that has at least one active thread (and an enabled user), watching the inbox. On Gmail it watches `\All`, which includes sent mail. It is read-only.
- Where IDLE can't cover Sent (no `\All`), Sent is read every time the inbox wakes the watcher and at least every 5 minutes (`WATCH_POLL_SECONDS`). Sent is read before the inbox, so a reply to a message just sent is matched.
- IDLE is restarted at least every 29 minutes, as RFC 2177 requires. Lost connections reconnect with exponential backoff, up to 5 minutes; a refused login waits 30 minutes.
- The last seen `UID` and `UIDVALIDITY` are saved for each folder, so a restart picks up where it left off without missing or repeating messages. After a `UIDVALIDITY` change the folder is read again by date, and messages already stored are recognised.
- A backfill notes where each folder ends before it searches, and the watcher reads again from there: a message that arrives while a conversation is being tracked isn't lost.
- When a message matches (§6.3; drafts never do), the server adds it to one thread, updates `lastActivityAt`, marks the thread **unread** and emits an internal `thread.message_added` event (§7). Reading the same message again changes nothing.
- A **paused** thread gets nothing. Resuming it adds what arrived while it was paused.
- The limits of §6.2 hold for new mail: a thread keeps its newest 200 messages (older ones are dropped) and stops remembering new Message-IDs after 500.
- Disabling a user stops their watchers; enabling them again restarts them. `WATCHER_ENABLED=false` switches the watcher off for the whole server.
- The server runs as a single process: two instances on one database would both watch every mailbox.

### 6.5 Endpoints
`GET /threads?updatedSince=…`, `GET /threads/:id` (the full conversation, oldest first), `PATCH /threads/:id` (pause, resume, mark read), `DELETE /threads/:id` (untrack).

- Summary: `{ id, mailboxId, subject, participants, status, unread, messageCount, lastActivityAt }`. `GET /threads` is ordered by `lastActivityAt` (date of the newest message), at most 500, with `mailboxId`, `status`, `unreadOnly` and `updatedSince` filters.
- `updatedSince` returns threads that were tracked, or got a message, after that moment by the server's clock, so a message that arrives late with an old date isn't missed.
- A newly tracked thread is `active` and not `unread`. `PATCH` takes `status` and/or `unread: false` (at least one). Reading a thread doesn't clear `unread`.
- `DELETE` removes the thread and its stored messages; nothing changes at the provider. Removing a mailbox does the same for all its threads.

---

## 7. Notifications (deferred)

**v1 sends no outside notifications.** The watcher is still active: it updates threads as mail arrives. People and LLMs find new activity by polling `GET /threads` or the `list_threads` tool with `updatedSince` or `unreadOnly`.

So delivery can be added later without changing the watcher, v1 already:
- emits an internal event, `thread.message_added`, with `{ threadId, mailboxId, subject, from, date, snippet }`, on an in-process event bus;
- has no listeners for it yet.

Later: a pluggable `Notifier` interface, a channel per user (webhook, email, ntfy, Telegram, …) and `GET`/`PUT /me/notifications`.

---

## 8. MCP endpoint

- `POST /mcp` uses the **Streamable HTTP** transport from `@modelcontextprotocol/sdk`, **stateless**: no `Mcp-Session-Id`, so the token is checked on every request. `GET` and `DELETE` are `405`.
- One JSON-RPC message per request: batches are `400`. A request with an `Origin` header, which only web pages send, is `403`.
- Auth: `Authorization: Bearer mcp_…`, a user API token or the token of a connected app (§1.8). The admin token gets `403`. A `401` says where an app can log in.
- Tools, each checked against the token's scopes:

| Tool | Scope |
|---|---|
| `list_mailboxes` | `mail:read` |
| `list_messages` (mailbox optional, `limit`, `unread`) | `mail:read` |
| `get_message` (`folder` required) | `mail:read` |
| `search_messages`, `get_messages`, `get_conversation`, `list_folders` | `mail:read` |
| `create_draft`, `update_draft`, `list_drafts`, `delete_draft` | `drafts:write` |
| `request_send`, `cancel_send_request` | `drafts:write` |
| `send_draft` (§5.5) | `drafts:write`, and `sendTo` is not `none` |
| `draft_reply`, `draft_forward` (§5.1) | `drafts:write` and `mail:read` |
| `get_attachment` (§4.4) | `mail:read` |
| `attach_file` (a text file), `remove_attachment` (§5.2) | `drafts:write` |
| `attach_from_email` (§5.2) | `drafts:write` and `mail:read` |
| `create_upload_link` (§5.3) | `drafts:write` |
| `mark_messages`, `archive_messages`, `move_messages`, `trash_messages` (§4.3) | `mail:organize` |
| `find_contacts` (§5.4) | `contacts:read` |
| `save_contact`, `delete_contact` (§5.4) | `contacts:write` |
| `track_thread`, `untrack_thread` | `threads:write` |
| `list_threads`, `get_thread` | `threads:read` |

No mailbox registration, no approving of recipients, no token or admin tools. `send_draft` is offered only to a token that may send, and the server's `instructions` say what that token can do. `request_send` only marks a draft for the user to send (§5), and returns `reviewUrl`, the web app page that opens it (§1.7). The address in links is the one the caller used, always `https` except on the same machine. Approving a send is not a tool: the server can't tell a person's yes from the model deciding to say it.

- A token is offered only the tools its scopes allow, and each call checks the scope again.
- Inputs are checked like the REST ones (the same draft and tracking rules). `track_thread` counts against the same per-user limit as `POST /threads`.
- Tool errors are results with `isError`; internal details are never included. Errors from MCPost are `{ error, message }`; invalid arguments and unknown (or not allowed) tools get the SDK's own text.
- `get_attachment` returns text files as text (cut at 20,000 characters), PDFs as the text of their pages, and PNG, JPEG, GIF and WebP up to 3 MB as images; other types answer `not_readable_here`.
- **PDFs** are recognised by `%PDF-` in their first 1024 bytes and read with `unpdf` (PDF.js), 20,000 characters at a time, whole pages: `pages`, `fromPage`, and `nextPage` to go on (argument `fromPage`). Only page text: a page without any is named as such, a file with none answers `no_text`, locked files `password_protected`, and filled-in form fields are missing. Each file is read in a thread of its own, at most two at once, ended after 15 s or when the process grows by 384 MB, since a small file can be built to exhaust a parser; then `not_readable_here`. Name and content are email content; an image can't sit between markers, so a line before it says what it is. A file of an email is attached by naming it (`attach_from_email`), and a file on the user's computer through a link (§5.3), so neither passes through the model.
- `get_message` never marks a message read. There is no tool to pause a thread or mark it read.
- Results are bounded: a message text is cut at 20,000 characters and all texts of one result at 200,000 (`truncated: true`); `list_drafts` returns `limit` drafts (default 20, max 100) without `rendered`, `list_threads` `limit` threads (default 50), `get_thread` the newest `limit` messages (default 30), and each says the `total`.

### 8.1 Email content is untrusted
Anyone in the world can write the emails an LLM reads, so they may contain prompt injection. To limit the damage:
- tool results mark email content clearly as untrusted data: the server's own fields (ids, status, counts) come in one block, everything taken from mail in a second one, between markers with a random part that an email can't guess. The server's `instructions` tell the model the same;
- text taken from a PDF can include words nobody sees on the page (white, tiny or covered): it is marked like any other email content;
- unless the user allowed it, the LLM can't send, so the worst it can do is write a bad draft and ask for it to be sent: a person reads it, recipients included, before it goes. With `approved` it reaches only people the user chose; `anyone` gives this protection up (§5.5);
- the LLM can't widen its own rights (§1.4).

---

## 9. Security checklist

- Passwords: **argon2id**. API and refresh tokens: stored as SHA-256 hashes. App passwords: AES-256-GCM (`CREDENTIALS_KEY`).
- Rate limiting (`@fastify/rate-limit`) on `/auth/*` (10/min per IP by default), `/admin/*` (30/min) and `POST /me/password`, `POST /mailboxes`, `POST /threads` (same limit as `/auth/*`, counted after the guard, so only authenticated callers use it up; `/mailboxes` counts per user). Search, batch read and conversation (§4) have their own per-user limit (`RATE_LIMIT_MAIL_MAX`, 60/min). Sending with a token has its own too, and a daily one (§5.5). `/oauth/*` allows as many as mail (60/min per IP), and `/me/oauth/*` as many as `/auth/*`, per user. The limit is checked **before** the admin token, so wrong guesses count too. Behind a proxy, `TRUST_PROXY=true` makes it use the real client IP: **exactly one proxy hop is trusted**, so the client IP is the address that proxy added last to `X-Forwarded-For`, and anything the client wrote there itself is ignored. With two proxies in a row (a CDN in front of the host's router) all clients behind one CDN server would share a limit. Leave it `false` unless clients can reach the server only through that proxy: anyone who connects directly is taken for the proxy and can fake their address. The store is in memory, which is fine for one server process.
- Logs hide `Authorization` headers, passwords, app passwords and tokens. The MongoDB URI is never logged or returned (Atlas URIs contain credentials); errors name only its host and database.
- Every request body is checked against a **zod** schema.
- HTTPS is required in production, through the host or a reverse proxy.

### 9.1 Error format

Every error response has the same shape:

```json
{ "error": "validation_failed", "message": "Request does not match the schema", "requestId": "req-1a", "issues": [ … ] }
```

- `error`: a stable code to switch on: `bad_request`, `validation_failed`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `rate_limited`, `not_implemented`, `internal_error`, …
- `message`: text for people.
- `requestId`: matches the server log line for that request.
- Any extra fields are details for that error (e.g. `issues` for validation, `retryAfter` for rate limits).
- A 5xx never includes internal details; those go only to the log.

### 9.2 Health check

`GET /health` (public) pings the database:
- `200 { "status": "ok", "db": "up" }`
- `503 { "status": "degraded", "db": "down" }`, so a host's health check can tell the server can't do real work.

The server refuses to start if the database can't be reached within `MONGODB_TIMEOUT_MS`.

---

## 10. Data model (MongoDB)

| Collection | Key fields |
|---|---|
| `users` | `_id, username (unique), passwordHash, disabled, createdAt` |
| `invites` | `_id, codeHash (unique), createdAt, expiresAt, usedAt, usedBy, revokedAt`. No TTL: expired and used invites are kept as history; status (`revoked` > `used` > `expired` > `open`) is worked out when reading. |
| `sessions` | One document per refresh token: `_id, userId, familyId, refreshHash (unique), createdAt, expiresAt (TTL), rotatedAt, revokedAt`. Expired ones are deleted by MongoDB. |
| `apiTokens` | `_id, userId, name, tokenHash (unique), prefix, scopes[], sendTo, createdAt, expiresAt, lastUsedAt, revokedAt, oauth? { clientId, host, accessExpiresAt }`. Revoked tokens are kept (they show in the list with `revokedAt`). `oauth` marks a connected app (§1.8). |
| `oauthCodes` | `_id, codeHash (unique), userId, grantId, clientId, clientHost, name, redirectUri, codeChallenge, scopes[], sendTo, grantExpiresAt, expiresAt (TTL), usedAt, replayed` (§1.8) |
| `oauthRefreshTokens` | `_id, tokenHash (unique), userId, grantId, clientId, createdAt, expiresAt (TTL), usedAt` (§1.8). Used ones stay until they expire, to notice a second use. |
| `mailboxes` | `_id, userId, provider, address, credEnc, label, createdAt` |
| `drafts` | `_id, userId, mailboxId, to, cc, bcc, subject, text, messageId, inReplyTo, references, providerCopy?, status (draft/sending/sent), rev, sendRequestedAt, sendUncertainAt?, attachments[], createdAt, updatedAt` |
| `draftFiles` | `_id, userId, mailboxId, draftId, data` (the bytes of one attachment) |
| `uploadGrants` | `_id, userId, tokenId, draftId, filename, contentType, secretHash (unique), createdAt, expiresAt (TTL)` (§5.3) |
| `contacts` | `_id, userId, nameKey (unique per user), name, email, createdAt, updatedAt` (§5.4) |
| `recipients` | `_id, userId, email (unique per user), createdAt` (§5.5) |
| `sendCounts` | `_id, userId, day (unique per user), count, expiresAt (TTL)` (§5.5) |
| `sendLog` | `_id, userId, tokenId, draftId, from, to, cc, bcc, subject, attachments[], at, outcome` (§5.5) |
| `threads` | `_id, userId, mailboxId, subject, participants[], gmThreadId?, knownMessageIds[], status (active/paused), unread, messageCount, lastActivityAt, createdAt, updatedAt, resumeFrom?` |
| `threadMessages` | `_id, threadId, userId, mailboxId, messageId, inReplyTo, references[], from, to, cc, date, subject, text, folder, uid` |
| `watchState` | `_id, userId, mailboxId, folder, uidValidity, lastUid, rev, scannedAt` |

All tables have an index on `userId`. `knownMessageIds` and `threadMessages.messageId` are indexed for matching.

The data layer sits behind repository interfaces, so another database could replace MongoDB later.

---

## 11. Tech stack

- Node.js LTS + **TypeScript**
- **Fastify**, with `@fastify/rate-limit`, `@fastify/sensible` and a zod type provider
- **imapflow** (IMAP, IDLE, APPEND), **nodemailer** (SMTP, building messages), **mailparser**
- **@modelcontextprotocol/sdk** (MCP server, Streamable HTTP)
- **unpdf** (PDF.js) for the text of PDF attachments (§8)
- **mongodb** driver
- **@node-rs/argon2** (argon2id, prebuilt, no install script), **jose** (JWT)
- Tests: **vitest**
- **Web app (§1.7):** React, built with Vite, served by `@fastify/static`.

---

## 12. Hosting

Because the watcher holds IMAP IDLE connections open, the server **must run all the time**. Hosts that put the app to sleep or run it only per request (serverless, sleeping free tiers) would break active tracking.

- Database: MongoDB Atlas free tier (M0, 512 MB). It runs apart from the server host.
- Server options: Oracle Cloud's Always Free virtual machine, a small paid VPS, or Railway.

---

## 13. Open questions

1. **Hosting**: which always-on host.
2. **Tiscali**: IMAP and SMTP hosts and login details, for when the adapter is built.
3. **Admin as a user**: should the admin create a normal user account for their own mailboxes? (Recommended: yes, so the god token is only ever used for admin work.)
4. **How long to keep thread data**: keep message bodies of tracked threads forever, or remove them after untracking or after a set time?

## 14. Out of scope for v1
- Outside notifications for thread activity (§7)
- OAuth2 login with Google (§1.8 is the other way round: apps logging in to MCPost)
- Dynamic registration of OAuth clients (deprecated in MCP)
- Reading Office attachments over MCP, scanned PDFs (no OCR), filled-in PDF form fields, and attachments over 10 MB
- In the web app: searching, deleting or archiving mail, and paging
