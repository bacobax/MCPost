/**
 * Mail providers — SPEC §2. One adapter per provider; the hosts live here and nowhere else:
 * a request never names a host, so the server can't be pointed at an arbitrary address.
 *
 * Both providers use implicit TLS and log in with the full address and an app password.
 * Custom domains are fine on either (Google Workspace, Aruba hosting), so the address is not
 * checked against the provider.
 *
 * The SPEC interface's `threadIdFor` is the `nativeThreads` flag (the id itself is read by
 * src/services/thread-source.ts), and `watchFolders` is the function below.
 */

export const PROVIDER_IDS = ['gmail', 'aruba'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface MailEndpoint {
  host: string;
  port: number;
  /** true = implicit TLS from the first byte (ports 993 and 465). */
  secure: boolean;
}

export interface MailProvider {
  id: ProviderId;
  imap: MailEndpoint;
  smtp: MailEndpoint;
  auth: 'app-password';
  /** true = the provider files a copy of sent mail in Sent by itself (Gmail does), so we must not append one. */
  savesSentCopy: boolean;
  /** true = the server groups conversations itself (Gmail X-GM-THRID, searched in the \All folder). */
  nativeThreads: boolean;
  /** Cleans up what the user typed. Gmail shows app passwords as four groups of four letters. */
  normalizePassword(password: string): string;
}

export const PROVIDERS: Readonly<Record<ProviderId, MailProvider>> = {
  gmail: {
    id: 'gmail',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    auth: 'app-password',
    savesSentCopy: true,
    nativeThreads: true,
    normalizePassword: (password) => password.replace(/\s+/g, ''),
  },
  aruba: {
    id: 'aruba',
    imap: { host: 'imaps.aruba.it', port: 993, secure: true },
    smtp: { host: 'smtps.aruba.it', port: 465, secure: true },
    auth: 'app-password',
    savesSentCopy: false,
    nativeThreads: false,
    // A mailbox password may contain spaces, so it is used exactly as typed.
    normalizePassword: (password) => password,
  },
};

/**
 * The folders the watcher reads (SPEC §6.4), in reading order. The last one is watched with IDLE; the
 * others are polled. Sent comes before INBOX: a reply may reference only a message just sent.
 */
export function watchFolders(provider: MailProvider, found: { all: string | null; sent: string | null }): string[] {
  if (provider.nativeThreads && found.all) return [found.all];
  return found.sent ? [found.sent, 'INBOX'] : ['INBOX'];
}

export function getProvider(id: ProviderId): MailProvider {
  return PROVIDERS[id];
}
