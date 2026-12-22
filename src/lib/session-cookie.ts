/**
 * The browser's refresh token cookie — SPEC §1.3. The web app never sees the token: HttpOnly keeps
 * scripts out, SameSite=Strict keeps other sites from sending it, and it only travels to /auth.
 * `Secure` is always set; browsers treat http://localhost as secure (Safari does not).
 */
export const REFRESH_COOKIE = 'mcpost_rt';

const ATTRIBUTES = 'Path=/auth; HttpOnly; Secure; SameSite=Strict';

export function refreshCookie(refreshToken: string, maxAgeSeconds: number): string {
  return `${REFRESH_COOKIE}=${refreshToken}; ${ATTRIBUTES}; Max-Age=${maxAgeSeconds}`;
}

export function clearedRefreshCookie(): string {
  return `${REFRESH_COOKIE}=; ${ATTRIBUTES}; Max-Age=0`;
}

/** The refresh token in a `Cookie` header, or null. */
export function readRefreshCookie(header: string | undefined): string | null {
  for (const part of header?.split(';') ?? []) {
    const [name, value] = part.trim().split('=');
    if (name === REFRESH_COOKIE && value) return value;
  }
  return null;
}
