import { postgresSslOption } from '@intentmeans/db';
import { describe, expect, it, vi } from 'vitest';

const TLS = { rejectUnauthorized: true } as const;

describe('postgresSslOption on a published host', () => {
  it('requires TLS for a remote host even when the database name contains localhost', () => {
    expect(postgresSslOption('postgres://u:p@db.example.com/localhost_copy', true)).toEqual(TLS);
  });

  it('requires TLS when the hostname merely starts with localhost', () => {
    expect(postgresSslOption('postgres://u:p@localhost.example.com/x', true)).toEqual(TLS);
  });

  it('requires TLS when another parameter value contains sslmode=disable', () => {
    expect(
      postgresSslOption('postgres://u:p@db.example.com/x?application_name=sslmode=disable', true),
    ).toEqual(TLS);
  });

  it('ignores localhost and sslmode=disable text in the user and password', () => {
    expect(postgresSslOption('postgres://localhost:p@db.example.com/x', true)).toEqual(TLS);
    expect(postgresSslOption('postgres://u:localhost@db.example.com/x', true)).toEqual(TLS);
    expect(
      postgresSslOption('postgres://localhost:sslmode=disable@db.example.com/x', true),
    ).toEqual(TLS);
    expect(postgresSslOption('postgres://u:sslmode=disable@db.example.com/x', true)).toEqual(TLS);
  });

  it('ignores sslmode text in the path and in other parameters', () => {
    expect(postgresSslOption('postgres://u:p@db.example.com/sslmode=disable', true)).toEqual(TLS);
    expect(
      postgresSslOption('postgres://u:p@db.example.com/x?application_name=localhost', true),
    ).toEqual(TLS);
  });

  it('requires TLS for a remote host with no sslmode', () => {
    expect(postgresSslOption('postgres://u:p@db.example.com/x', true)).toEqual(TLS);
  });

  it('requires TLS for a non-loopback IPv6 host', () => {
    expect(postgresSslOption('postgres://u:p@[2001:db8::1]:5432/x', true)).toEqual(TLS);
  });
});

describe('postgresSslOption host query parameter', () => {
  it('requires TLS when ?host= points a local URL at a remote server', () => {
    expect(postgresSslOption('postgres://u:p@localhost/x?host=db.example.com', true)).toEqual(TLS);
    expect(
      postgresSslOption('postgres://u:p@localhost/x?host=localhost&host=db.example.com', true),
    ).toEqual(TLS);
  });

  it.each([
    'postgres://u:p@db.example.com/x?host=localhost',
    'postgres://u:p@db.example.com/x?host=/var/run/postgresql',
    'postgres://u:p@localhost/x?host=%2Ftmp',
  ])('treats %s as local', (url) => {
    expect(postgresSslOption(url, true)).toBeUndefined();
  });
});

describe('postgresSslOption local hosts', () => {
  it.each([
    'postgres://u:p@localhost/x',
    'postgres://u:p@localhost:5432/x',
    'postgres://u:p@127.0.0.1/x',
    'postgres://u:p@127.0.0.1:5432/x',
    'postgres://u:p@[::1]/x',
    'postgres://u:p@[::1]:5432/x',
  ])('returns undefined for %s whether published or not', (url) => {
    expect(postgresSslOption(url, true)).toBeUndefined();
    expect(postgresSslOption(url, false)).toBeUndefined();
  });
});

describe('postgresSslOption explicit sslmode query parameter', () => {
  it('honours sslmode=disable for remote and local hosts, published or not', () => {
    expect(
      postgresSslOption('postgres://u:p@db.example.com/x?sslmode=disable', true),
    ).toBeUndefined();
    expect(
      postgresSslOption('postgres://u:p@db.example.com/x?sslmode=disable', false),
    ).toBeUndefined();
    expect(postgresSslOption('postgres://u:p@localhost/x?sslmode=disable', true)).toBeUndefined();
  });

  it.each(['require', 'verify-ca', 'verify-full'])(
    'requires TLS for sslmode=%s even when unpublished or local',
    (sslmode) => {
      expect(
        postgresSslOption(`postgres://u:p@db.example.com/x?sslmode=${sslmode}`, false),
      ).toEqual(TLS);
      expect(postgresSslOption(`postgres://u:p@db.example.com/x?sslmode=${sslmode}`, true)).toEqual(
        TLS,
      );
      expect(postgresSslOption(`postgres://u:p@localhost/x?sslmode=${sslmode}`, false)).toEqual(
        TLS,
      );
    },
  );

  it('does not treat sslmode text outside the sslmode parameter as explicit sslmode', () => {
    // sslmode=require only inside application_name must not force TLS.
    expect(
      postgresSslOption('postgres://u:p@db.example.com/x?application_name=sslmode=require', false),
    ).toBeUndefined();
    // sslmode=require only in the password must not force TLS.
    expect(
      postgresSslOption('postgres://u:sslmode=require@db.example.com/x', false),
    ).toBeUndefined();
  });

  it('reads sslmode alongside other query parameters', () => {
    expect(
      postgresSslOption(
        'postgres://u:p@db.example.com/x?application_name=api&sslmode=disable',
        true,
      ),
    ).toBeUndefined();
  });
});

describe('postgresSslOption when unpublished', () => {
  it('returns undefined for a remote host with no sslmode', () => {
    expect(postgresSslOption('postgres://u:p@db.example.com/x', false)).toBeUndefined();
    expect(postgresSslOption('postgres://u:p@db.example.com/x')).toBeUndefined();
  });
});

describe('postgresSslOption unparseable URLs', () => {
  it('fails closed to TLS on a published host without throwing', () => {
    expect(postgresSslOption('postgres://u:p@[::1/db', true)).toEqual(TLS);
    expect(postgresSslOption('not a connection string', true)).toEqual(TLS);
  });

  it('returns undefined when unpublished', () => {
    expect(postgresSslOption('postgres://u:p@[::1/db', false)).toBeUndefined();
  });

  it('never logs the connection string', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(postgresSslOption('postgres://u:SUPERSECRET@[::1/db', true)).toEqual(TLS);
      const printed = [...log.mock.calls, ...error.mock.calls, ...warn.mock.calls].flat().join(' ');
      expect(printed).not.toContain('SUPERSECRET');
    } finally {
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });
});
