export type Guard = 'admin' | 'session' | 'apiToken' | 'public';

/**
 * Every specified route: method, example URL, SPEC.md section, the auth guard that must protect it,
 * and whether it is still a 501 stub. Keep in step with src/routes/ and the Bruno collection in api/.
 */
export const ROUTES: Array<[method: string, url: string, spec: string, guard: Guard, stub: boolean]> = [
  // admin — §1.2
  ['POST', '/admin/invites', '§1.2', 'admin', false],
  ['GET', '/admin/invites', '§1.2', 'admin', false],
  ['DELETE', '/admin/invites/0123456789abcdef01234567', '§1.2', 'admin', false],
  ['GET', '/admin/users', '§1.2', 'admin', false],
  ['PATCH', '/admin/users/0123456789abcdef01234567', '§1.2', 'admin', false],
  // auth — §1.2, §1.3
  ['POST', '/auth/register', '§1.2', 'public', false],
  ['POST', '/auth/login', '§1.3', 'public', false],
  ['POST', '/auth/refresh', '§1.3', 'public', false],
  ['POST', '/auth/logout', '§1.3', 'public', false],
  // me — §1.3, §1.4
  ['GET', '/me', '§1.3', 'session', false],
  ['POST', '/me/password', '§1.3', 'session', false],
  ['GET', '/me/api-tokens', '§1.4', 'session', false],
  ['POST', '/me/api-tokens', '§1.4', 'session', false],
  ['POST', '/me/api-tokens/0123456789abcdef01234567/rotate', '§1.4', 'session', false],
  ['DELETE', '/me/api-tokens/0123456789abcdef01234567', '§1.4', 'session', false],
  // mailboxes — §3
  ['GET', '/mailboxes', '§3', 'apiToken', false],
  ['POST', '/mailboxes', '§3', 'apiToken', false],
  ['DELETE', '/mailboxes/0123456789abcdef01234567', '§3', 'apiToken', false],
  // messages — §4
  ['GET', '/messages', '§4', 'apiToken', false],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages', '§4', 'apiToken', false],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages/latest', '§4', 'apiToken', false],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages/42', '§4', 'apiToken', false],
  // drafts — §5
  ['POST', '/mailboxes/0123456789abcdef01234567/drafts', '§5', 'apiToken', false],
  ['GET', '/drafts', '§5', 'apiToken', false],
  ['GET', '/drafts/0123456789abcdef01234567', '§5', 'apiToken', false],
  ['PATCH', '/drafts/0123456789abcdef01234567', '§5', 'apiToken', false],
  ['DELETE', '/drafts/0123456789abcdef01234567', '§5', 'apiToken', false],
  ['POST', '/drafts/0123456789abcdef01234567/send', '§5', 'apiToken', false],
  // threads — §6
  ['GET', '/threads', '§6.5', 'apiToken', false],
  ['POST', '/threads', '§6.2', 'apiToken', false],
  ['GET', '/threads/0123456789abcdef01234567', '§6.5', 'apiToken', false],
  ['PATCH', '/threads/0123456789abcdef01234567', '§6.5', 'apiToken', false],
  ['DELETE', '/threads/0123456789abcdef01234567', '§6.5', 'apiToken', false],
  // mcp — §8
  ['POST', '/mcp', '§8', 'apiToken', true],
  ['GET', '/mcp', '§8', 'apiToken', true],
  ['DELETE', '/mcp', '§8', 'apiToken', true],
];

/** Routes that still answer 501. */
export const STUB_ROUTES = ROUTES.filter((r) => r[4]);
