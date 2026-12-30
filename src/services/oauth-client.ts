import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';

/**
 * Who an app is — SPEC §1.8. An app's `client_id` is the https address of a small JSON document that
 * names it and lists where it may be sent back to (OAuth Client ID Metadata Documents). The address
 * comes from whoever made the link, so fetching it must never reach inside this server's network.
 */

export interface OAuthClient {
  id: string;
  /** What the app calls itself. Anyone can write anything here: always shown next to `host`. */
  name: string;
  /** Where its document lives. This is the part that can't be made up. */
  host: string;
  redirectUris: string[];
}

/** Gets the text of a metadata document. Tests pass a fake, so nothing is contacted. */
export type ClientDocumentFetcher = (url: URL) => Promise<string>;

const TIMEOUT_MS = 5000;
const MAX_BYTES = 32 * 1024;

const badClient = (message: string) => new AppError(400, 'invalid_client', message);

const PRIVATE_V4 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE_V4.addSubnet(net, bits, 'ipv4');

/** Global unicast only, without the ranges that wrap an IPv4 address or are not for use. */
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const SPECIAL_V6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) SPECIAL_V6.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return !PRIVATE_V4.check(ip, 'ipv4');
  return version === 6 && PUBLIC_V6.check(ip, 'ipv6') && !SPECIAL_V6.check(ip, 'ipv6');
}

/** The connection goes to the very address checked here, so a second DNS answer can't redirect it. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    const [first] = addresses;
    if (!first || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new Error('not a public address'), '', 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

/** One GET, no redirects, bounded in time and size. */
export const fetchClientDocument: ClientDocumentFetcher = (url) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        lookup: publicLookup,
        agent: false,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'MCPost' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          req.destroy();
          return reject(new Error(`status ${res.statusCode}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) req.destroy(new Error('document too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });

/** The address of a metadata document, or an error. Exactly as written: ids are compared as text. */
export function clientIdUrl(clientId: string): URL {
  const url = URL.canParse(clientId) ? new URL(clientId) : null;
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.href !== clientId ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    clientId.includes('#') ||
    url.pathname === '/' ||
    !url.hostname.includes('.') ||
    url.hostname.endsWith('.') ||
    isIP(url.hostname) !== 0
  ) {
    throw badClient('This app does not identify itself in a way MCPost supports (its client_id must be an https address)');
  }
  return url;
}

const document = z.object({
  client_id: z.string(),
  client_name: z.string(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(100),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});

/** One line, without the invisible characters that could reorder or hide text on the consent screen. */
const cleanName = (name: string) => name.replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, 64).trim();

export async function loadClient(fetchDocument: ClientDocumentFetcher, clientId: string): Promise<OAuthClient> {
  const url = clientIdUrl(clientId);
  let text: string;
  try {
    text = await fetchDocument(url);
  } catch {
    // No reason given: it would tell the caller what this server can and can't reach.
    throw badClient('The app’s description could not be loaded. Try again in a moment');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw badClient('The app’s description is not valid');
  }
  const parsed = document.safeParse(json);
  if (!parsed.success || parsed.data.client_id !== clientId) throw badClient('The app’s description is not valid');
  const doc = parsed.data;
  // Apps here are public clients: PKCE, no secret. ChatGPT prefers a signed key but lists `none` too.
  const methods = [doc.token_endpoint_auth_method ?? 'none', ...(doc.token_endpoint_auth_methods_supported ?? [])];
  if (!methods.includes('none')) throw badClient('This app signs in to servers in a way MCPost does not support');
  return { id: clientId, name: cleanName(doc.client_name) || url.hostname, host: url.hostname, redirectUris: doc.redirect_uris };
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** A program on the user's own computer, such as Codex or Claude Code. */
export const isLoopback = (url: URL) => url.protocol === 'http:' && LOOPBACK.has(url.hostname);

/**
 * The address to send the browser back to, if the app registered it; else null. Exact match, except that
 * a program on the user's computer may listen on any port (RFC 8252 §7.3).
 */
export function allowedRedirect(client: Pick<OAuthClient, 'redirectUris'>, requested: string): URL | null {
  const url = URL.canParse(requested) ? new URL(requested) : null;
  if (!url || requested.includes('#') || url.username || url.password) return null;
  if (url.protocol === 'https:') return client.redirectUris.includes(requested) ? url : null;
  if (!isLoopback(url)) return null;
  const portless = (u: URL) => `${u.hostname}${u.pathname}${u.search}`;
  const listed = client.redirectUris.some((r) => {
    if (!URL.canParse(r)) return false;
    const u = new URL(r);
    return isLoopback(u) && portless(u) === portless(url);
  });
  return listed ? url : null;
}
