export function postgresSslOption(
  connectionString: string,
  published = false,
): { rejectUnauthorized: true } | undefined {
  if (connectionString.includes('sslmode=disable')) {
    return undefined;
  }
  if (
    connectionString.includes('sslmode=require') ||
    connectionString.includes('sslmode=verify-ca') ||
    connectionString.includes('sslmode=verify-full')
  ) {
    return { rejectUnauthorized: true };
  }
  const local = /localhost|127\.0\.0\.1/.test(connectionString);
  if (published && !local) {
    return { rejectUnauthorized: true };
  }
  return undefined;
}
