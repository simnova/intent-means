const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

function isLocalHostname(hostname: string): boolean {
  // WHATWG URLs serialize IPv6 hostnames with brackets (e.g. `[::1]`).
  const normalized = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return LOCAL_HOSTNAMES.has(normalized);
}

/**
 * Decide the Postgres TLS option from the parsed hostname and the `sslmode`
 * query parameter only, never from substrings elsewhere in the connection
 * string (user, password, database name, other parameters).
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
  if (published && !isLocalHostname(parsed.hostname)) {
    return { rejectUnauthorized: true };
  }
  return undefined;
}
