/**
 * Where this server is reached, for the links the MCP tools hand out (SPEC §8): the address the
 * caller used. https everywhere but on this machine, so a link's secret never travels in the clear.
 * Null for a Host that isn't a plain host name: it would end up inside a shell command.
 */
export function publicUrl(host: string): string | null {
  if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(host)) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  return `${local ? 'http' : 'https'}://${host}`;
}
