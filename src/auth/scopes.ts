/**
 * API token scopes — SPEC §1.4.
 * Mail routes declare the scope they need in their route config: `{ config: { scope: 'mail:read' } }`.
 */
export const SCOPES = [
  'mail:read', //       list and read messages
  'drafts:write', //    create, edit, delete drafts
  'threads:read', //    read tracked threads
  'threads:write', //   track and untrack threads
  'mailboxes:write', // register and remove mailboxes
  'mail:send', //       send a draft over SMTP — REST only, never exposed on /mcp
] as const;

export type Scope = (typeof SCOPES)[number];

/** Default scopes for a token meant for an LLM: no sending, no mailbox registration. */
export const LLM_PRESET: readonly Scope[] = [
  'mail:read',
  'drafts:write',
  'threads:read',
  'threads:write',
];
