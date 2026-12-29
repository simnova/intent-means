/**
 * Reject NUL bytes in a Postgres connection string before it reaches `pg`.
 *
 * pg-protocol serializes startup parameters (`database`,
 * `application_name`, `options`, ...) as NUL-terminated strings, so an
 * embedded NUL splits the value early and shifts every later key/value
 * pair (CVE-2026-142201 / SNYK-JS-PGPROTOCOL-23400642). A percent-encoded
 * `%00` is decoded to a NUL byte by `pg-connection-string`, so both the
 * raw and the decoded forms are rejected. Defence in depth alongside the
 * pnpm patch for pg-protocol (`patches/pg-protocol@1.16.1.patch`).
 */
export function assertNoNulBytesInPostgresConnectionString(connectionString: string): void {
  if (
    connectionString.includes('\0') ||
    /%00/i.test(connectionString) ||
    decode(connectionString).includes('\0')
  ) {
    throw new Error(
      'Postgres connection string must not contain NUL bytes (CVE-2026-142201). ' +
        'Check the database, application_name, and options parameters.',
    );
  }
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
