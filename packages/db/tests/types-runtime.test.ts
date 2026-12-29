import {
  asBoolean,
  asIso,
  asIsoOrNull,
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  readLastReconcileAt,
  recordReconcileSuccess,
  type SqlClient,
} from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

describe('db value coercion helpers', () => {
  it('coerces numbers from number, bigint, and numeric strings', () => {
    expect(asNumber(42)).toBe(42);
    expect(asNumber(42n)).toBe(42);
    expect(asNumber('3.5')).toBe(3.5);
    expect(asNumber('nope')).toBeNaN();
    expect(() => asNumber(null)).toThrow('Expected numeric value');
    expect(() => asNumber(undefined)).toThrow('Expected numeric value');
    expect(() => asNumber(true)).toThrow('Expected numeric value');
  });

  it('maps nullish numbers to null', () => {
    expect(asNumberOrNull(null)).toBeNull();
    expect(asNumberOrNull(undefined)).toBeNull();
    expect(asNumberOrNull('7')).toBe(7);
  });

  it('coerces strings and dates, rejecting other shapes', () => {
    const date = new Date('2026-01-02T03:04:05.000Z');
    expect(asString('abc')).toBe('abc');
    expect(asString(date)).toBe('2026-01-02T03:04:05.000Z');
    expect(() => asString(42)).toThrow('Expected string value');
    expect(asStringOrNull(null)).toBeNull();
    expect(asStringOrNull(undefined)).toBeNull();
    expect(asStringOrNull(date)).toBe('2026-01-02T03:04:05.000Z');
  });

  it('requires real booleans and parses JSON strings', () => {
    expect(asBoolean(true)).toBe(true);
    expect(asBoolean(false)).toBe(false);
    expect(() => asBoolean('true')).toThrow('Expected boolean value');
    expect(asJson<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    const already: unknown = { b: 2 };
    expect(asJson(already)).toBe(already);
  });

  it('normalizes timestamps from dates and strings', () => {
    const date = new Date('2026-01-02T03:04:05.000Z');
    expect(asIso(date)).toBe('2026-01-02T03:04:05.000Z');
    expect(asIso('2026-01-02T03:04:05Z')).toBe('2026-01-02T03:04:05.000Z');
    expect(() => asIso(42)).toThrow('Expected timestamp');
    expect(asIsoOrNull(null)).toBeNull();
    expect(asIsoOrNull(undefined)).toBeNull();
    expect(asIsoOrNull('2026-01-02')).toBe('2026-01-02T00:00:00.000Z');
  });
});

describe('runtime reconcile status', () => {
  function fakeClient(rows: Array<Record<string, unknown>>): {
    client: SqlClient;
    queries: string[];
  } {
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        return rows;
      },
      exec: async () => undefined,
      transaction: async <T>(fn: (tx: SqlClient) => Promise<T>) => fn(client as SqlClient),
      close: async () => undefined,
    } as SqlClient;
    return { client, queries };
  }

  it('records a successful reconcile upsert', async () => {
    const { client, queries } = fakeClient([]);
    await recordReconcileSuccess(client);
    expect(queries[0]).toContain('INSERT INTO runtime_status');
  });

  it('reads the last reconcile time as ISO, handling Date, string, and missing rows', async () => {
    const fromDate = fakeClient([{ last_reconcile_at: new Date('2026-01-02T03:04:05.000Z') }]);
    await expect(readLastReconcileAt(fromDate.client)).resolves.toBe('2026-01-02T03:04:05.000Z');

    const fromString = fakeClient([{ last_reconcile_at: '2026-01-02T03:04:05Z' }]);
    await expect(readLastReconcileAt(fromString.client)).resolves.toBe('2026-01-02T03:04:05.000Z');

    const missing = fakeClient([]);
    await expect(readLastReconcileAt(missing.client)).resolves.toBeNull();

    const nullish = fakeClient([{ last_reconcile_at: null }]);
    await expect(readLastReconcileAt(nullish.client)).resolves.toBeNull();
  });
});
