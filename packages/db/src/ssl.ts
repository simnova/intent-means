const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

function isLocalHostname(hostname: string): boolean {
  // WHATWG URLs serialize IPv6 hostnames with brackets (e.g. `[::1]`).
  const normalized = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  // A host starting with `/` is a Unix socket directory.
  return normalized.startsWith('/') || LOCAL_HOSTNAMES.has(normalized);
}

/**
 * Decide the Postgres TLS option from the host pg connects to (the `host` query
 * parameter, else the parsed hostname) and the `sslmode` parameter only, never
 * from substrings elsewhere in the connection string (user, password, database
 * name, other parameters).
 *
 * An unparseable URL on a published host fails closed to TLS. Nothing is
 * logged or thrown here, so the connection string is never printed.
 */
export function postgresSslOption(
  connectionString: string,
  published = false,
): { rejectUnauthorized: true } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    return published ? { rejectUnauthorized: true } : undefined;
  }
  const sslmode = parsed.searchParams.get('sslmode')?.toLowerCase();
  if (sslmode === 'disable') {
    return undefined;
  }
  if (sslmode === 'require' || sslmode === 'verify-ca' || sslmode === 'verify-full') {
    return { rejectUnauthorized: true };
  }
  // pg takes the last `host` parameter over the URL hostname.
  const host = parsed.searchParams.getAll('host').at(-1) || parsed.hostname;
  if (published && !isLocalHostname(host)) {
    return { rejectUnauthorized: true };
  }
  return undefined;
}
