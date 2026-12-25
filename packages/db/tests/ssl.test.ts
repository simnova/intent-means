import { postgresSslOption } from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

describe('postgres TLS', () => {
  it('verifies certificates when SSL is required', () => {
    expect(postgresSslOption('postgres://db.example/intentmeans?sslmode=require')).toEqual({
      rejectUnauthorized: true,
    });
    expect(postgresSslOption('postgres://db.example/intentmeans?sslmode=verify-full')).toEqual({
      rejectUnauthorized: true,
    });
  });

  it('verifies certificates on a published non-local host', () => {
    expect(postgresSslOption('postgres://db.example/intentmeans', true)).toEqual({
      rejectUnauthorized: true,
    });
  });

  it('does not enable TLS for local Postgres or sslmode=disable', () => {
    expect(postgresSslOption('postgres://intentmeans@127.0.0.1/intentmeans', true)).toBeUndefined();
    expect(
      postgresSslOption('postgres://db.example/intentmeans?sslmode=disable', true),
    ).toBeUndefined();
  });
});
