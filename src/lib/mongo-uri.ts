/**
 * Helpers for MongoDB connection strings. Atlas URIs embed a username and password,
 * so a URI must never be logged or returned as is: use `describeMongoUri` instead.
 */

/** The database name in the URI path (`mongodb://host/<db>?…`), or undefined if there is none. */
export function databaseNameFromUri(uri: string): string | undefined {
  const afterScheme = uri.split('://')[1];
  if (!afterScheme) return undefined;
  const authorityEnd = afterScheme.search(/[/?]/);
  if (authorityEnd === -1 || afterScheme[authorityEnd] === '?') return undefined;
  const name = afterScheme.slice(authorityEnd + 1).split('?')[0];
  return name ? decodeURIComponent(name) : undefined;
}

/** A safe description for logs and errors: scheme, hosts and database, never credentials. */
export function describeMongoUri(uri: string): string {
  const [scheme, rest] = uri.split('://');
  if (!scheme || !rest) return 'the configured MONGODB_URI';
  // Credentials are percent-encoded, so the authority (user:pass@hosts) ends at the first '/' or '?'.
  const authorityEnd = rest.search(/[/?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const hosts = authority.slice(authority.lastIndexOf('@') + 1);
  const db = databaseNameFromUri(uri);
  return `${scheme}://${hosts}${db ? `/${db}` : ''}`;
}
