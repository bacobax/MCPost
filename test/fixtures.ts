import type { AppConfig } from '../src/config.js';

export const testConfig: AppConfig = {
  env: 'test',
  host: '127.0.0.1',
  port: 0,
  logLevel: 'silent',
  adminToken: 'test-admin-token-0123456789abcdef0123456789',
  adminRoutesEnabled: true,
  mongodbUri: 'mongodb://127.0.0.1:27017/mcpost-test',
  credentialsKey: undefined,
  jwtSecret: undefined,
};

export type Guard = 'admin' | 'session' | 'apiToken' | 'public';

/**
 * Every specified route: method, example URL, SPEC.md section, and the auth guard that must protect it.
 * Keep in step with src/routes/ and the Bruno collection in api/.
 */
export const ROUTES: Array<[method: string, url: string, spec: string, guard: Guard]> = [
  // admin — §1.2
  ['POST', '/admin/invites', '§1.2', 'admin'],
  ['GET', '/admin/invites', '§1.2', 'admin'],
  ['DELETE', '/admin/invites/inv1', '§1.2', 'admin'],
  ['GET', '/admin/users', '§1.2', 'admin'],
  ['PATCH', '/admin/users/usr1', '§1.2', 'admin'],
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
  ['POST', '/me/api-tokens/tok1/rotate', '§1.4', 'session'],
  ['DELETE', '/me/api-tokens/tok1', '§1.4', 'session'],
  // mailboxes — §3
  ['GET', '/mailboxes', '§3', 'apiToken'],
  ['POST', '/mailboxes', '§3', 'apiToken'],
  ['DELETE', '/mailboxes/mbx1', '§3', 'apiToken'],
  // messages — §4
  ['GET', '/messages', '§4', 'apiToken'],
  ['GET', '/mailboxes/mbx1/messages', '§4', 'apiToken'],
  ['GET', '/mailboxes/mbx1/messages/latest', '§4', 'apiToken'],
  ['GET', '/mailboxes/mbx1/messages/42', '§4', 'apiToken'],
  // drafts — §5
  ['POST', '/mailboxes/mbx1/drafts', '§5', 'apiToken'],
  ['GET', '/drafts', '§5', 'apiToken'],
  ['GET', '/drafts/drf1', '§5', 'apiToken'],
  ['PATCH', '/drafts/drf1', '§5', 'apiToken'],
  ['DELETE', '/drafts/drf1', '§5', 'apiToken'],
  ['POST', '/drafts/drf1/send', '§5', 'apiToken'],
  // threads — §6
  ['GET', '/threads', '§6.5', 'apiToken'],
  ['POST', '/threads', '§6.2', 'apiToken'],
  ['GET', '/threads/thr1', '§6.5', 'apiToken'],
  ['PATCH', '/threads/thr1', '§6.5', 'apiToken'],
  ['DELETE', '/threads/thr1', '§6.5', 'apiToken'],
  // mcp — §8
  ['POST', '/mcp', '§8', 'apiToken'],
  ['GET', '/mcp', '§8', 'apiToken'],
  ['DELETE', '/mcp', '§8', 'apiToken'],
];
