export type Guard = 'admin' | 'session' | 'apiToken' | 'upload' | 'public';

/**
 * Every specified route: method, example URL, SPEC.md section, and the auth guard that must protect it. Keep in step with src/routes/ and the Bruno collection in api/.
 */
export const ROUTES: Array<[method: string, url: string, spec: string, guard: Guard]> = [
  // admin — §1.2
  ['POST', '/admin/invites', '§1.2', 'admin'],
  ['GET', '/admin/invites', '§1.2', 'admin'],
  ['DELETE', '/admin/invites/0123456789abcdef01234567', '§1.2', 'admin'],
  ['GET', '/admin/users', '§1.2', 'admin'],
  ['PATCH', '/admin/users/0123456789abcdef01234567', '§1.2', 'admin'],
  ['GET', '/admin/users/0123456789abcdef01234567', '§1.2', 'admin'],
  ['DELETE', '/admin/users/0123456789abcdef01234567', '§1.2', 'admin'],
  // auth — §1.2, §1.3
  ['POST', '/auth/register', '§1.2', 'public'],
  ['POST', '/auth/login', '§1.3', 'public'],
  ['POST', '/auth/refresh', '§1.3', 'public'],
  ['POST', '/auth/logout', '§1.3', 'public'],
  // me — §1.3, §1.4
  ['GET', '/me', '§1.3', 'session'],
  ['POST', '/me/password', '§1.3', 'session'],
  ['GET', '/me/api-tokens', '§1.4', 'session'],
  ['POST', '/me/api-tokens', '§1.4', 'session'],
  ['POST', '/me/api-tokens/0123456789abcdef01234567/rotate', '§1.4', 'session'],
  ['DELETE', '/me/api-tokens/0123456789abcdef01234567', '§1.4', 'session'],
  ['POST', '/me/oauth/request', '§1.8', 'session'],
  ['POST', '/me/oauth/approve', '§1.8', 'session'],
  // connecting apps — §1.8
  ['GET', '/.well-known/oauth-protected-resource', '§1.8', 'public'],
  ['GET', '/.well-known/oauth-protected-resource/mcp', '§1.8', 'public'],
  ['GET', '/.well-known/oauth-authorization-server', '§1.8', 'public'],
  ['GET', '/oauth/authorize', '§1.8', 'public'],
  ['POST', '/oauth/token', '§1.8', 'public'],
  ['GET', '/me/recipients', '§5.5', 'session'],
  ['POST', '/me/recipients', '§5.5', 'session'],
  ['DELETE', '/me/recipients/0123456789abcdef01234567', '§5.5', 'session'],
  ['GET', '/me/send-log', '§5.5', 'session'],
  // mailboxes — §3
  ['GET', '/mailboxes', '§3', 'apiToken'],
  ['POST', '/mailboxes', '§3', 'apiToken'],
  ['DELETE', '/mailboxes/0123456789abcdef01234567', '§3', 'apiToken'],
  // messages — §4
  ['GET', '/messages', '§4', 'apiToken'],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages', '§4', 'apiToken'],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages/latest', '§4', 'apiToken'],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages/42', '§4', 'apiToken'],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages/42/conversation', '§4', 'apiToken'],
  ['GET', '/mailboxes/0123456789abcdef01234567/folders', '§4', 'apiToken'],
  ['POST', '/messages/search', '§4', 'apiToken'],
  ['POST', '/messages/batch', '§4', 'apiToken'],
  ['POST', '/messages/organize', '§4.3', 'apiToken'],
  // drafts — §5
  ['POST', '/mailboxes/0123456789abcdef01234567/drafts', '§5', 'apiToken'],
  ['GET', '/drafts', '§5', 'apiToken'],
  ['GET', '/drafts/0123456789abcdef01234567', '§5', 'apiToken'],
  ['PATCH', '/drafts/0123456789abcdef01234567', '§5', 'apiToken'],
  ['DELETE', '/drafts/0123456789abcdef01234567', '§5', 'apiToken'],
  ['POST', '/drafts/0123456789abcdef01234567/send-request', '§5', 'apiToken'],
  ['DELETE', '/drafts/0123456789abcdef01234567/send-request', '§5', 'apiToken'],
  ['POST', '/me/drafts/0123456789abcdef01234567/send', '§5', 'session'],
  ['POST', '/drafts/0123456789abcdef01234567/send', '§5.5', 'apiToken'],
  ['POST', '/mailboxes/0123456789abcdef01234567/messages/42/reply', '§5.1', 'apiToken'],
  ['POST', '/mailboxes/0123456789abcdef01234567/messages/42/forward', '§5.1', 'apiToken'],
  ['GET', '/mailboxes/0123456789abcdef01234567/messages/42/attachments/0', '§4.4', 'apiToken'],
  ['POST', '/drafts/0123456789abcdef01234567/attachments', '§5.2', 'apiToken'],
  ['POST', '/drafts/0123456789abcdef01234567/attachments/from-message', '§5.2', 'apiToken'],
  ['GET', '/drafts/0123456789abcdef01234567/attachments/0123456789abcdef01234567', '§5.2', 'apiToken'],
  ['DELETE', '/drafts/0123456789abcdef01234567/attachments/0123456789abcdef01234567', '§5.2', 'apiToken'],
  ['POST', '/uploads', '§5.3', 'upload'],
  // contacts — §5.4
  ['GET', '/contacts', '§5.4', 'apiToken'],
  ['PUT', '/contacts', '§5.4', 'apiToken'],
  ['DELETE', '/contacts/0123456789abcdef01234567', '§5.4', 'apiToken'],
  // threads — §6
  ['GET', '/threads', '§6.5', 'apiToken'],
  ['POST', '/threads', '§6.2', 'apiToken'],
  ['GET', '/threads/0123456789abcdef01234567', '§6.5', 'apiToken'],
  ['PATCH', '/threads/0123456789abcdef01234567', '§6.5', 'apiToken'],
  ['DELETE', '/threads/0123456789abcdef01234567', '§6.5', 'apiToken'],
  // mcp — §8
  ['POST', '/mcp', '§8', 'apiToken'],
  ['GET', '/mcp', '§8', 'apiToken'],
  ['DELETE', '/mcp', '§8', 'apiToken'],
];
