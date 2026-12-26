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

/**
 * Who a token may send mail to (SPEC §5.5). Not a scope: the choices exclude each other, and no preset
 * can give one by accident. The user picks it when creating the token; it can't be changed afterwards.
 */
export const SEND_TO = [
  'none', //     can't send: it writes drafts and asks
  'approved', // only to addresses the user approved
  'anyone',
] as const;

export type SendTo = (typeof SEND_TO)[number];

/** What a stored token may do. Missing (older tokens) or not understood = it can't send. */
export const knownSendTo = (stored: unknown): SendTo => SEND_TO.find((s) => s === stored) ?? 'none';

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
