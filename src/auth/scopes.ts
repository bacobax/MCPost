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
  'mail:organize', //   mark read, archive, move and trash (never delete for good)
  'contacts:read', //   list and search contacts
  'contacts:write', //  save and delete contacts
] as const;

export type Scope = (typeof SCOPES)[number];

/*
 * There is no scope for sending: no API token can send (SPEC §5). Only the user's login session can.
 */

/** Keeps the scopes that still exist: a stored token may carry one that was removed (`mail:send`). */
export const knownScopes = (stored: readonly string[]): Scope[] => stored.filter((s): s is Scope => (SCOPES as readonly string[]).includes(s));

/** Default scopes for a token meant for an LLM: no mailbox registration, and no changes to existing mail. */
export const LLM_PRESET: readonly Scope[] = [
  'mail:read',
  'drafts:write',
  'threads:read',
  'threads:write',
  'contacts:read',
  'contacts:write',
];
