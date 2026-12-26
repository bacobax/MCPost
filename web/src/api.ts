/**
 * Talking to the server. Three credentials, none of them in web storage:
 *  - refresh token: an HttpOnly cookie, out of reach of this code (SPEC §1.3);
 *  - access token: in memory, for /me/*;
 *  - this tab's API token: in memory, for the mail routes. Only its id is stored, to rotate or revoke it.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TAB_TOKEN = 'mcpost.tokenId';
const BROWSER_TOKENS = 'mcpost.tokenIds';
export const WEB_TOKEN_NAME = 'Web app';
const WEB_TOKEN_HOURS = 12;

let accessToken: string | null = null;
let apiToken: Promise<string> | null = null;
let onSignedOut = () => {};

const channel = new BroadcastChannel('mcpost');

export function watchSignOut(handler: () => void): void {
  onSignedOut = handler;
  channel.onmessage = () => {
    forget();
    handler();
  };
}

async function send<T>(method: string, url: string, body?: unknown, token?: string | null, keepalive = false): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      credentials: 'same-origin',
      keepalive,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError(0, 'network', 'The server can’t be reached.');
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

// --- session ---------------------------------------------------------------------------------

/** One refresh at a time, across tabs too: using a refresh token twice signs out everywhere (§1.3). */
export function refresh(): Promise<void> {
  return navigator.locks.request('mcpost-refresh', async () => {
    const res = await send<{ accessToken: string }>('POST', '/auth/refresh', { cookie: true }, null, true);
    accessToken = res.accessToken;
  });
}

export async function login(username: string, password: string): Promise<void> {
  await navigator.locks.request('mcpost-refresh', async () => {
    const res = await send<{ accessToken: string }>('POST', '/auth/login', { username, password, cookie: true });
    accessToken = res.accessToken;
  });
}

export function register(inviteCode: string, username: string, password: string): Promise<unknown> {
  return send('POST', '/auth/register', { inviteCode, username, password });
}

/** A request with the session token (/me/*), refreshing it once when it has expired. */
export async function session<T>(method: string, url: string, body?: unknown): Promise<T> {
  try {
    return await send<T>(method, url, body, accessToken);
  } catch (err) {
    // A wrong current password is a 401 too: it is not a reason to refresh.
    if (!(err instanceof ApiError) || err.status !== 401 || err.code === 'invalid_credentials') throw err;
    try {
      await refresh();
    } catch (refreshError) {
      if (refreshError instanceof ApiError && refreshError.status === 401) {
        forget();
        onSignedOut();
      }
      throw refreshError;
    }
    return send<T>(method, url, body, accessToken);
  }
}

// --- this tab's API token ---------------------------------------------------------------------

function browserTokens(): string[] {
  try {
    return JSON.parse(localStorage.getItem(BROWSER_TOKENS) ?? '[]') as string[];
  } catch {
    return [];
  }
}

export const tabTokenId = () => sessionStorage.getItem(TAB_TOKEN);

async function obtainToken(rotateStored: boolean): Promise<string> {
  const stored = tabTokenId();
  if (rotateStored && stored) {
    try {
      const res = await session<{ token: string }>('POST', `/me/api-tokens/${stored}/rotate`);
      return res.token;
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) throw err;
    }
  }
  const res = await session<{ id: string; token: string }>('POST', '/me/api-tokens', {
    name: WEB_TOKEN_NAME,
    preset: 'full',
    expiresAt: new Date(Date.now() + WEB_TOKEN_HOURS * 3_600_000).toISOString(),
  });
  sessionStorage.setItem(TAB_TOKEN, res.id);
  localStorage.setItem(BROWSER_TOKENS, JSON.stringify([...browserTokens(), res.id].slice(-20)));
  return res.token;
}

function webToken(rotateStored: boolean): Promise<string> {
  apiToken ??= obtainToken(rotateStored).catch((err: unknown) => {
    apiToken = null;
    throw err;
  });
  return apiToken;
}

/** Expired or revoked, or made before a scope existed: this app's tokens always have every scope. */
const needsNewToken = (err: unknown) => err instanceof ApiError && (err.status === 401 || err.code === 'insufficient_scope');

/** A request to a mail route. A token that no longer does is replaced once. */
export async function mail<T>(method: string, url: string, body?: unknown): Promise<T> {
  const used = webToken(true);
  try {
    return await send<T>(method, url, body, await used);
  } catch (err) {
    if (!needsNewToken(err)) throw err;
    if (apiToken === used) apiToken = null;
    return send<T>(method, url, body, await webToken(false));
  }
}

/** Saves a file from a mail route. The token goes in a header, so a plain link would not do. */
export async function download(url: string, filename: string): Promise<void> {
  const get = async (token: string) => fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const used = webToken(true);
  let res = await get(await used);
  if (res.status === 401) {
    if (apiToken === used) apiToken = null;
    res = await get(await webToken(false));
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? `Request failed (${res.status})`);
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await res.blob());
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

// --- sign out ---------------------------------------------------------------------------------

function forget(): void {
  accessToken = null;
  apiToken = null;
  sessionStorage.removeItem(TAB_TOKEN);
}

/**
 * Revokes this browser's web tokens BEFORE ending the session (/me refuses afterwards), then tells
 * the other tabs, which hold those tokens in memory.
 */
export async function signOut(): Promise<void> {
  for (const id of browserTokens()) {
    await session('DELETE', `/me/api-tokens/${id}`).catch(() => {});
  }
  localStorage.removeItem(BROWSER_TOKENS);
  await send('POST', '/auth/logout', { cookie: true });
  forget();
  channel.postMessage('signed-out');
}

// --- admin ------------------------------------------------------------------------------------

export function admin<T>(key: string, method: string, url: string, body?: unknown): Promise<T> {
  return send<T>(method, url, body, key);
}
