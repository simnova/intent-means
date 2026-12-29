import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  claimLane,
  getSyncStatus,
  pollSync,
  publishBroadcast,
  releaseLane,
} from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';

type LaneClaim = ReturnType<typeof claimLane>['claim'];
type PublishBroadcastOptions = Parameters<typeof publishBroadcast>[1];

const T0 = '2026-01-01T00:00:00.000Z';
const tmpRoots: string[] = [];

function makeSyncDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'live-sync-test-'));
  tmpRoots.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function claimFile(syncDir: string, lane: string): string {
  return path.join(syncDir, 'claims', `${lane}.json`);
}

function cursorFile(syncDir: string, lane: string): string {
  return path.join(syncDir, 'cursors', `${lane}.json`);
}

function eventsFile(syncDir: string): string {
  return path.join(syncDir, 'events.ndjson');
}

// Replace the events ledger with a directory so reads fail with EISDIR
// even when running as root (where an unreadable file mode would not).
// Returns the ledger content that was replaced, for later restoration.
function replaceEventsWithDirectory(syncDir: string): string {
  const eventsPath = eventsFile(syncDir);
  const content = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : '';
  rmSync(eventsPath, { recursive: true, force: true });
  mkdirSync(eventsPath, { recursive: true });
  return content;
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

function seedClaimFile(syncDir: string, lane: string, value: unknown): void {
  mkdirSync(path.join(syncDir, 'claims'), { recursive: true });
  writeFileSync(claimFile(syncDir, lane), `${JSON.stringify(value)}\n`, 'utf8');
}

function validClaim(overrides: Partial<LaneClaim> = {}): LaneClaim {
  return {
    lane: 'lane-a',
    paths: ['src/a.ts'],
    claimed_at: T0,
    expires_at: '2026-01-01T01:00:00.000Z',
    updated_at: T0,
    ...overrides,
  };
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('claimLane path overlap', () => {
  it('reports exact path overlaps', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'lane-b', paths: ['src/shared.ts'], now: T0 });

    const result = claimLane(dir, {
      lane: 'lane-a',
      paths: ['src/shared.ts', 'src/only-a.ts'],
      now: T0,
    });

    expect(result.overlaps).toEqual([
      { other_lane: 'lane-b', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);
  });

  it('reports slash-boundary prefix overlaps in both directions', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'lane-b', paths: ['src'], now: T0 });
    claimLane(dir, { lane: 'lane-c', paths: ['src/deep'], now: T0 });

    const mineIsDeep = claimLane(dir, { lane: 'lane-a', paths: ['src/deep/other.ts'], now: T0 });
    expect(mineIsDeep.overlaps).toEqual(
      expect.arrayContaining([
        { other_lane: 'lane-b', my_path: 'src/deep/other.ts', other_path: 'src' },
        { other_lane: 'lane-c', my_path: 'src/deep/other.ts', other_path: 'src/deep' },
      ]),
    );
    expect(mineIsDeep.overlaps).toHaveLength(2);

    const dir2 = makeSyncDir();
    claimLane(dir2, { lane: 'lane-b', paths: ['src/deep/file.ts'], now: T0 });
    const mineIsPrefix = claimLane(dir2, { lane: 'lane-a', paths: ['src/deep'], now: T0 });
    expect(mineIsPrefix.overlaps).toEqual([
      { other_lane: 'lane-b', my_path: 'src/deep', other_path: 'src/deep/file.ts' },
    ]);
  });

  it('does not report sibling overlaps such as a/b versus a/bc', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'lane-b', paths: ['a/bc', 'a/c', 'ab'], now: T0 });

    const result = claimLane(dir, { lane: 'lane-a', paths: ['a/b'], now: T0 });

    expect(result.overlaps).toEqual([]);
  });

  it('normalizes repo-relative paths before storing and comparing', () => {
    const dir = makeSyncDir();
    const result = claimLane(dir, {
      lane: 'lane-a',
      paths: ['./src\\a.ts', 'src//a.ts/', 'src/./b.ts', 'src/b.ts'],
      now: T0,
    });

    expect(result.claim.paths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(readJson(claimFile(dir, 'lane-a'))).toEqual(result.claim);

    claimLane(dir, { lane: 'lane-b', paths: ['src'], now: T0 });
    const overlaps = claimLane(dir, { lane: 'lane-c', paths: ['src/a.ts'], now: T0 }).overlaps;
    expect(overlaps).toEqual(
      expect.arrayContaining([
        { other_lane: 'lane-a', my_path: 'src/a.ts', other_path: 'src/a.ts' },
        { other_lane: 'lane-b', my_path: 'src/a.ts', other_path: 'src' },
      ]),
    );
  });

  it('rejects traversal and absolute paths', () => {
    const dir = makeSyncDir();
    for (const badPath of ['../evil.ts', 'src/../../evil.ts', '/etc/passwd', 'C:\\evil.ts']) {
      expect(() => claimLane(dir, { lane: 'lane-a', paths: [badPath], now: T0 })).toThrow(
        /repo-relative|traversal/,
      );
      expect(() =>
        publishBroadcast(dir, {
          lane: 'lane-a',
          kind: 'note',
          summary: 'x',
          paths: [badPath],
          now: T0,
        }),
      ).toThrow(/repo-relative|traversal/);
    }
  });

  it('rejects an empty path list for a claim', () => {
    const dir = makeSyncDir();
    expect(() => claimLane(dir, { lane: 'lane-a', paths: [], now: T0 })).toThrow(/at least one/);
  });
});

describe('claimLane TTL and renewal', () => {
  it('applies the default TTL and omits absent optional fields', () => {
    const dir = makeSyncDir();
    const { claim } = claimLane(dir, { lane: 'lane-a', paths: ['src/a.ts'], now: T0 });

    expect(claim.claimed_at).toBe(T0);
    expect(claim.updated_at).toBe(T0);
    expect(claim.expires_at).toBe('2026-01-01T00:15:00.000Z');
    expect('branch' in claim).toBe(false);
    expect('host' in claim).toBe(false);
  });

  it('preserves claimed_at on renewal while updating expires_at and updated_at', () => {
    const dir = makeSyncDir();
    claimLane(dir, {
      lane: 'lane-a',
      paths: ['src/a.ts'],
      branch: 'feature/a',
      host: 'host-1',
      ttlMs: 60000,
      now: T0,
    });

    const renewed = claimLane(dir, {
      lane: 'lane-a',
      paths: ['src/a2.ts'],
      ttlMs: 120000,
      now: '2026-01-01T00:00:30.000Z',
    }).claim;

    expect(renewed.claimed_at).toBe(T0);
    expect(renewed.updated_at).toBe('2026-01-01T00:00:30.000Z');
    expect(renewed.expires_at).toBe('2026-01-01T00:02:30.000Z');
    expect(renewed.paths).toEqual(['src/a2.ts']);
    // Branch/host carry over when a renewal does not replace them.
    expect(renewed.branch).toBe('feature/a');
    expect(renewed.host).toBe('host-1');
  });

  it('rejects invalid TTL values', () => {
    const dir = makeSyncDir();
    for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => claimLane(dir, { lane: 'lane-a', paths: ['a.ts'], ttlMs, now: T0 })).toThrow(
        /ttlMs/,
      );
    }
  });

  it('caps ttlMs at 30 days so expires_at is always a valid date', () => {
    const dir = makeSyncDir();
    const { claim } = claimLane(dir, {
      lane: 'lane-a',
      paths: ['src/a.ts'],
      ttlMs: 365 * 24 * 60 * 60 * 1000,
      now: T0,
    });

    expect(claim.expires_at).toBe(
      new Date(Date.parse(T0) + 30 * 24 * 60 * 60 * 1000).toISOString(),
    );
  });

  it('ignores expired other lanes when claiming without deleting their claim files', () => {
    const dir = makeSyncDir();
    const expired = claimLane(dir, {
      lane: 'lane-b',
      paths: ['src/shared.ts'],
      ttlMs: 1000,
      now: T0,
    }).claim;
    expect(existsSync(claimFile(dir, 'lane-b'))).toBe(true);

    const result = claimLane(dir, {
      lane: 'lane-a',
      paths: ['src/shared.ts'],
      now: '2026-01-01T00:00:05.000Z',
    });

    expect(result.overlaps).toEqual([]);
    // The expired claim is left in place: deleting it here could race a
    // concurrent renewal by lane-b and remove the renewed claim.
    expect(existsSync(claimFile(dir, 'lane-b'))).toBe(true);
    expect(readJson(claimFile(dir, 'lane-b'))).toEqual(expired);
  });
});

describe('claimLane case collisions', () => {
  it('rejects a lane differing only by letter case, names the existing lane, and leaves it intact', () => {
    const dir = makeSyncDir();
    const original = claimLane(dir, { lane: 'Feature', paths: ['src/a.ts'], now: T0 }).claim;

    expect(() => claimLane(dir, { lane: 'feature', paths: ['src/b.ts'], now: T0 })).toThrow(
      /"Feature"/,
    );
    expect(() => claimLane(dir, { lane: 'FEATURE', paths: ['src/b.ts'], now: T0 })).toThrow(
      /"Feature"/,
    );

    // The existing claim is untouched and still the only listed claim: on a
    // case-insensitive volume the rejected claim must not have overwritten
    // Feature.json with mismatched content that listClaims would drop.
    expect(readJson(claimFile(dir, 'Feature'))).toEqual(original);
    expect(readdirSync(path.join(dir, 'claims'))).toEqual(['Feature.json']);
    expect(getSyncStatus(dir, { now: T0 }).active_claims).toEqual([original]);
  });

  it('still renews the exact same lane including its case', () => {
    const dir = makeSyncDir();
    claimLane(dir, {
      lane: 'Feature',
      paths: ['src/a.ts'],
      ttlMs: 60000,
      now: T0,
    });

    const renewed = claimLane(dir, {
      lane: 'Feature',
      paths: ['src/a2.ts'],
      ttlMs: 120000,
      now: '2026-01-01T00:00:30.000Z',
    }).claim;

    expect(renewed.lane).toBe('Feature');
    expect(renewed.claimed_at).toBe(T0);
    expect(renewed.updated_at).toBe('2026-01-01T00:00:30.000Z');
    expect(renewed.paths).toEqual(['src/a2.ts']);
    expect(readdirSync(path.join(dir, 'claims'))).toEqual(['Feature.json']);
    expect(getSyncStatus(dir, { now: '2026-01-01T00:00:30.000Z' }).active_claims).toEqual([
      renewed,
    ]);
  });

  it('lets a case variant replace an expired claim, leaving exactly one listed claim file', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'Feature', paths: ['src/a.ts'], ttlMs: 1000, now: T0 });

    // Still rejected while the original claim is live.
    expect(() =>
      claimLane(dir, { lane: 'feature', paths: ['src/b.ts'], ttlMs: 60000, now: T0 }),
    ).toThrow(/"Feature"/);

    const replaced = claimLane(dir, {
      lane: 'feature',
      paths: ['src/b.ts'],
      ttlMs: 60000,
      now: '2026-01-01T00:00:05.000Z',
    }).claim;

    expect(replaced.lane).toBe('feature');
    expect(replaced.claimed_at).toBe('2026-01-01T00:00:05.000Z');
    expect(readdirSync(path.join(dir, 'claims'))).toEqual(['feature.json']);
    expect(readJson(claimFile(dir, 'feature'))).toEqual(replaced);

    const status = getSyncStatus(dir, { now: '2026-01-01T00:00:05.000Z' });
    expect(status.active_claims).toEqual([replaced]);
    expect(status.stale_count).toBe(0);
    expect(
      pollSync(dir, { lane: 'feature', advanceCursor: false, now: '2026-01-01T00:00:05.000Z' })
        .active_lanes,
    ).toEqual([replaced]);
  });
});

describe('lane validation', () => {
  it.each([
    '..',
    '../evil',
    'a/b',
    'a\\b',
    'a..b',
    '.hidden',
    'trailing.',
    '',
    'has space',
    'bad\nlane',
    'bad\tlane',
  ])('rejects unsafe lane ID %j', (lane) => {
    const dir = makeSyncDir();
    expect(() => claimLane(dir, { lane, paths: ['a.ts'], now: T0 })).toThrow(/unsafe lane ID/);
    expect(() => publishBroadcast(dir, { lane, kind: 'note', summary: 'x', now: T0 })).toThrow(
      /unsafe lane ID/,
    );
    expect(() => pollSync(dir, { lane, now: T0 })).toThrow(/unsafe lane ID/);
    expect(() => releaseLane(dir, { lane })).toThrow(/unsafe lane ID/);
  });

  it('accepts ordinary slug lane IDs', () => {
    const dir = makeSyncDir();
    for (const lane of ['lane-a', 'lane_1', 'Agent2', 'a.b-c_d']) {
      expect(claimLane(dir, { lane, paths: [`src/${lane}.ts`], now: T0 }).claim.lane).toBe(lane);
    }
  });
});

describe('publishBroadcast', () => {
  it('assigns monotonic sequence numbers and fills defaults', () => {
    const dir = makeSyncDir();
    const first = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'contract',
      summary: 'changed the API',
      now: T0,
    });
    const second = publishBroadcast(dir, {
      lane: 'lane-b',
      kind: 'schema',
      summary: 'added a column',
      paths: ['./db/schema.ts'],
      symbols: ['User', ' User ', 'id'],
      now: '2026-01-01T00:01:00.000Z',
    });

    expect(first.seq).toBe(1);
    expect(first.paths).toEqual([]);
    expect(first.symbols).toEqual([]);
    expect(first.created_at).toBe(T0);
    expect(first.id).not.toBe('');
    expect(second.seq).toBe(2);
    expect(second.paths).toEqual(['db/schema.ts']);
    expect(second.symbols).toEqual(['User', 'id']);
    expect(second.created_at).toBe('2026-01-01T00:01:00.000Z');

    const lines = readFileSync(path.join(dir, 'events.ndjson'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
  });

  it('deduplicates a consecutive retry from the same lane after normalization', () => {
    const dir = makeSyncDir();
    const first = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'contract',
      summary: '  API changed  ',
      paths: ['./src\\a.ts', 'src//a.ts/', 'src/./b.ts'],
      symbols: [' Foo ', 'Foo', 'Bar'],
      now: T0,
    });
    expect(first.deduplicated).toBeUndefined();
    expect(first.seq).toBe(1);
    expect(first.summary).toBe('API changed');
    expect(first.paths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(first.symbols).toEqual(['Foo', 'Bar']);

    // A retry whose raw paths/symbols/summary only differ before
    // normalization returns the existing broadcast: same id/seq/created_at,
    // deduplicated:true, and no new ledger entry or sequence consumed.
    const retry = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'contract',
      summary: 'API changed',
      paths: ['src/a.ts', './src/b.ts'],
      symbols: ['Foo', ' Bar '],
      now: '2026-01-01T00:05:00.000Z',
    });
    expect(retry).toEqual({ ...first, deduplicated: true });
    expect(retry.created_at).toBe(T0);

    const retryAgain = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'contract',
      summary: 'API changed',
      paths: ['src/a.ts', 'src/b.ts'],
      symbols: ['Foo', 'Bar'],
      now: '2026-01-01T00:06:00.000Z',
    });
    expect(retryAgain).toEqual({ ...first, deduplicated: true });
    expect(readFileSync(path.join(dir, 'events.ndjson'), 'utf8').trim().split('\n')).toHaveLength(
      1,
    );
    expect(getSyncStatus(dir, { now: T0 }).broadcasts).toEqual([first]);

    // The deduped retries consumed no sequence number.
    const next = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'contract',
      summary: 'second change',
      paths: ['src/a.ts', 'src/b.ts'],
      symbols: ['Foo', 'Bar'],
      now: '2026-01-01T00:07:00.000Z',
    });
    expect(next.seq).toBe(2);
    expect(next.deduplicated).toBeUndefined();
  });

  it('deduplicates against the publishing lane latest broadcast even when another lane intervened', () => {
    const dir = makeSyncDir();
    const first = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'a announcement',
      paths: ['src/a.ts'],
      symbols: ['A'],
      now: T0,
    });
    publishBroadcast(dir, {
      lane: 'lane-b',
      kind: 'note',
      summary: 'b announcement',
      now: T0,
    });

    const retry = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'a announcement',
      paths: ['./src/a.ts'],
      symbols: [' A '],
      now: '2026-01-01T00:05:00.000Z',
    });
    expect(retry).toEqual({ ...first, deduplicated: true });
    expect(getSyncStatus(dir, { now: T0 }).broadcasts.map((b) => b.seq)).toEqual([1, 2]);
  });

  it('does not deduplicate nonduplicates or a repeat that is no longer the lane latest', () => {
    const dir = makeSyncDir();
    const base: PublishBroadcastOptions = {
      lane: 'lane-a',
      kind: 'note',
      summary: 'base',
      paths: ['src/a.ts'],
      symbols: ['A'],
      now: T0,
    };
    const first = publishBroadcast(dir, base);
    expect(first.seq).toBe(1);

    // Same content from a different lane is not a retry by this lane.
    const otherLane = publishBroadcast(dir, { ...base, lane: 'lane-b' });
    expect(otherLane.seq).toBe(2);
    expect(otherLane.deduplicated).toBeUndefined();

    // Differing in any one of kind, summary, paths, or symbols is new.
    const diffKind = publishBroadcast(dir, { ...base, kind: 'hotspot' });
    expect(diffKind.seq).toBe(3);
    expect(diffKind.deduplicated).toBeUndefined();
    const diffSummary = publishBroadcast(dir, { ...base, kind: 'hotspot', summary: 'other' });
    expect(diffSummary.seq).toBe(4);
    expect(diffSummary.deduplicated).toBeUndefined();
    const diffPaths = publishBroadcast(dir, {
      ...base,
      kind: 'hotspot',
      summary: 'other',
      paths: ['src/b.ts'],
    });
    expect(diffPaths.seq).toBe(5);
    expect(diffPaths.deduplicated).toBeUndefined();
    const diffSymbols = publishBroadcast(dir, {
      ...base,
      kind: 'hotspot',
      summary: 'other',
      paths: ['src/b.ts'],
      symbols: ['B'],
    });
    expect(diffSymbols.seq).toBe(6);
    expect(diffSymbols.deduplicated).toBeUndefined();

    // Repeating the original `base` broadcast is no longer a consecutive
    // retry for lane-a (its latest is now diffSymbols), so it gets a new seq.
    const repeat = publishBroadcast(dir, base);
    expect(repeat.seq).toBe(7);
    expect(repeat.deduplicated).toBeUndefined();
    expect(repeat.id).not.toBe(first.id);
    expect(getSyncStatus(dir, { now: T0 }).broadcasts.map((b) => b.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it('validates kind and summary', () => {
    const dir = makeSyncDir();
    expect(() =>
      publishBroadcast(dir, {
        lane: 'lane-a',
        // @ts-expect-error -- runtime validation test for an invalid kind
        kind: 'bogus',
        summary: 'x',
        now: T0,
      }),
    ).toThrow(/Invalid kind/);
    expect(() =>
      publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: '  ', now: T0 }),
    ).toThrow(/summary/);
    expect(() =>
      publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: 'two\nlines', now: T0 }),
    ).toThrow(/summary/);
  });

  it('recovers a stale publish lock from a dead owner and continues the sequence', () => {
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    if (typeof dead.pid !== 'number') {
      throw new Error('could not obtain a dead child pid');
    }
    const dir = makeSyncDir();
    const lockDir = path.join(dir, '.publish.lock');
    mkdirSync(lockDir, { recursive: true });
    const staleTime = new Date(Date.now() - 60000);
    writeFileSync(
      path.join(lockDir, 'owner.json'),
      `${JSON.stringify({
        token: 'stale-token',
        pid: dead.pid,
        created_at: staleTime.toISOString(),
      })}\n`,
      'utf8',
    );
    utimesSync(path.join(lockDir, 'owner.json'), staleTime, staleTime);
    utimesSync(lockDir, staleTime, staleTime);

    const broadcast = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'after stale lock',
    });

    expect(broadcast.seq).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
  });

  it('recovers a stale publish lock with no recognizable owner', () => {
    const dir = makeSyncDir();
    const lockDir = path.join(dir, '.publish.lock');
    mkdirSync(lockDir, { recursive: true });
    const staleTime = new Date(Date.now() - 60000);
    utimesSync(lockDir, staleTime, staleTime);

    const broadcast = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'after ownerless stale lock',
    });

    expect(broadcast.seq).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
  });

  it('does not reclaim a lock owned by a live process merely because its timestamp is stale', async () => {
    const dir = makeSyncDir();
    const lockDir = path.join(dir, '.publish.lock');
    mkdirSync(lockDir, { recursive: true });
    const staleTime = new Date(Date.now() - 60000);
    const owner = {
      token: 'live-token',
      pid: process.pid,
      created_at: staleTime.toISOString(),
    };
    writeFileSync(path.join(lockDir, 'owner.json'), `${JSON.stringify(owner)}\n`, 'utf8');
    utimesSync(path.join(lockDir, 'owner.json'), staleTime, staleTime);
    utimesSync(lockDir, staleTime, staleTime);

    // Run the publisher in a child process: it writes a marker immediately
    // before calling publishBroadcast, so the parent knows the child is
    // blocked on the live-owned lock without waiting out the lock timeout.
    const liveSyncPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'dist',
      'index.js',
    );
    const markerPath = path.join(dir, 'publisher-started.txt');
    const resultPath = path.join(dir, 'publisher-result.json');
    const childScriptPath = path.join(dir, 'publisher-child.mjs');
    writeFileSync(
      childScriptPath,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { publishBroadcast } from ${JSON.stringify(pathToFileURL(liveSyncPath).href)};`,
        `writeFileSync(${JSON.stringify(markerPath)}, 'started\\n', 'utf8');`,
        `const broadcast = publishBroadcast(${JSON.stringify(dir)}, {`,
        `  lane: 'lane-a',`,
        `  kind: 'note',`,
        `  summary: 'blocked by live lock',`,
        `});`,
        `writeFileSync(${JSON.stringify(resultPath)}, \`\${JSON.stringify(broadcast)}\\n\`, 'utf8');`,
        '',
      ].join('\n'),
      'utf8',
    );

    const child = spawn(process.execPath, [childScriptPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const childDone = new Promise<number | null>((resolve) => {
      child.on('close', (code) => {
        resolve(code);
      });
    });

    try {
      const deadline = Date.now() + 20_000;
      while (!existsSync(markerPath)) {
        if (child.exitCode !== null) {
          throw new Error(`publisher child exited early (${child.exitCode}): ${stderr}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`publisher child did not start: ${stderr}`);
        }
        await sleep(25);
      }
      // Give a buggy reclaim every chance to steal the lock, then verify the
      // live owner's lock is untouched and nothing was published.
      await sleep(750);
      expect(child.exitCode).toBeNull();
      expect(existsSync(path.join(dir, 'events.ndjson'))).toBe(false);
      expect(readJson(path.join(lockDir, 'owner.json'))).toEqual(owner);

      // Simulate the live owner releasing its lock; the waiting publisher
      // should now acquire it and publish.
      rmSync(lockDir, { recursive: true, force: true });
      const code = await Promise.race([childDone, sleep(20_000).then(() => 'timeout' as const)]);
      expect(code).toBe(0);
      const published = JSON.parse(readFileSync(resultPath, 'utf8')) as { seq: number };
      expect(published.seq).toBe(1);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await childDone;
      }
    }
  }, 60_000);

  it('appends a newline separator after a malformed unterminated trailing line', () => {
    const dir = makeSyncDir();
    const eventsPath = path.join(dir, 'events.ndjson');
    writeFileSync(eventsPath, '{not json', 'utf8');

    const broadcast = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'after malformed line',
      now: T0,
    });

    expect(broadcast.seq).toBe(1);
    const lines = readFileSync(eventsPath, 'utf8').split('\n');
    expect(lines[0]).toBe('{not json');
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      id: broadcast.id,
      seq: 1,
      summary: 'after malformed line',
    });
    expect(pollSync(dir, { lane: 'lane-b', now: T0 }).events).toEqual([broadcast]);
    expect(getSyncStatus(dir, { now: T0 }).broadcasts).toEqual([broadcast]);
  });
});

describe('pollSync cursors and events', () => {
  it('excludes self events by default and advances across all events', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: 'a1', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'b1', now: T0 });
    publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: 'a2', now: T0 });

    const first = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(first.events.map((event) => event.summary)).toEqual(['b1']);
    expect(first.cursor).toBe(3);

    const second = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(second.events).toEqual([]);
    expect(second.cursor).toBe(3);
  });

  it('includeSelf returns own events too', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: 'a1', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'b1', now: T0 });

    const result = pollSync(dir, { lane: 'lane-a', includeSelf: true, now: T0 });
    expect(result.events.map((event) => event.summary)).toEqual(['a1', 'b1']);
    expect(result.cursor).toBe(2);
  });

  it('honours sinceSeq and does not persist with advanceCursor=false', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'three', now: T0 });

    const peek = pollSync(dir, {
      lane: 'lane-a',
      sinceSeq: 1,
      advanceCursor: false,
      now: T0,
    });
    expect(peek.events.map((event) => event.summary)).toEqual(['two', 'three']);
    expect(peek.cursor).toBe(1);
    expect(existsSync(cursorFile(dir, 'lane-a'))).toBe(false);

    const advanced = pollSync(dir, { lane: 'lane-a', sinceSeq: 1, now: T0 });
    expect(advanced.cursor).toBe(3);
    expect(readJson(cursorFile(dir, 'lane-a'))).toEqual({ last_seq: 3 });

    const after = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(after.events).toEqual([]);
    expect(after.cursor).toBe(3);
  });

  it('never regresses the stored cursor', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });
    pollSync(dir, { lane: 'lane-a', now: T0 });

    const reread = pollSync(dir, { lane: 'lane-a', sinceSeq: 0, now: T0 });
    expect(reread.events).toHaveLength(2);
    expect(reread.cursor).toBe(2);

    const after = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(after.events).toEqual([]);
    expect(after.cursor).toBe(2);
  });

  it('validates sinceSeq', () => {
    const dir = makeSyncDir();
    for (const sinceSeq of [-1, 1.5, Number.NaN]) {
      expect(() => pollSync(dir, { lane: 'lane-a', sinceSeq, now: T0 })).toThrow(/sinceSeq/);
    }
  });

  it('clamps a sinceSeq beyond the latest event so the persisted cursor cannot poison future polls', () => {
    const dir = makeSyncDir();
    const empty = pollSync(dir, { lane: 'lane-a', sinceSeq: 999, now: T0 });
    expect(empty.events).toEqual([]);
    expect(empty.cursor).toBe(0);
    expect(readJson(cursorFile(dir, 'lane-a'))).toEqual({ last_seq: 0 });

    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    expect(pollSync(dir, { lane: 'lane-a', now: T0 }).events.map((e) => e.summary)).toEqual([
      'one',
    ]);

    const clamped = pollSync(dir, { lane: 'lane-a', sinceSeq: 999, now: T0 });
    expect(clamped.cursor).toBe(1);
    expect(readJson(cursorFile(dir, 'lane-a'))).toEqual({ last_seq: 1 });

    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });
    expect(pollSync(dir, { lane: 'lane-a', now: T0 }).events.map((e) => e.summary)).toEqual([
      'two',
    ]);
  });

  it('tracks cursors independently per lane', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-c', kind: 'note', summary: 'one', now: T0 });
    pollSync(dir, { lane: 'lane-a', now: T0 });
    publishBroadcast(dir, { lane: 'lane-c', kind: 'note', summary: 'two', now: T0 });

    expect(pollSync(dir, { lane: 'lane-a', now: T0 }).events.map((e) => e.summary)).toEqual([
      'two',
    ]);
    // lane-b has never polled, so it sees everything (excluding its own).
    expect(pollSync(dir, { lane: 'lane-b', now: T0 }).events.map((e) => e.summary)).toEqual([
      'one',
      'two',
    ]);
  });

  it('reports overlaps and active lanes from claims, ignoring expired claims', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'lane-a', paths: ['src/shared.ts'], ttlMs: 60000, now: T0 });
    claimLane(dir, { lane: 'lane-b', paths: ['src/shared.ts'], ttlMs: 60000, now: T0 });
    claimLane(dir, { lane: 'lane-c', paths: ['src/shared.ts'], ttlMs: 1000, now: T0 });

    const result = pollSync(dir, { lane: 'lane-a', now: '2026-01-01T00:00:10.000Z' });
    expect(result.overlaps).toEqual([
      { other_lane: 'lane-b', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);
    expect(result.active_lanes.map((claim) => claim.lane)).toEqual(['lane-a', 'lane-b']);
  });
});

describe('getSyncStatus', () => {
  it('returns empty status for a missing sync directory', () => {
    const dir = path.join(makeSyncDir(), 'does-not-exist-yet');
    expect(getSyncStatus(dir, { now: T0 })).toEqual({
      active_claims: [],
      stale_count: 0,
      overlaps: [],
      broadcasts: [],
    });
    expect(pollSync(dir, { lane: 'lane-a', now: T0 }).events).toEqual([]);
  });

  it('counts stale claims and reports all pairwise overlaps between active claims', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'lane-a', paths: ['src', 'src/only-a.ts'], ttlMs: 60000, now: T0 });
    claimLane(dir, { lane: 'lane-b', paths: ['src/b.ts'], ttlMs: 60000, now: T0 });
    claimLane(dir, { lane: 'lane-c', paths: ['src/only-a.ts', 'other.ts'], ttlMs: 60000, now: T0 });
    claimLane(dir, { lane: 'lane-old', paths: ['src/b.ts'], ttlMs: 1000, now: T0 });

    const status = getSyncStatus(dir, { now: '2026-01-01T00:00:10.000Z' });

    expect(status.active_claims.map((claim) => claim.lane)).toEqual(['lane-a', 'lane-b', 'lane-c']);
    expect(status.stale_count).toBe(1);
    expect(status.overlaps).toEqual(
      expect.arrayContaining([
        { lane: 'lane-a', other_lane: 'lane-b', my_path: 'src', other_path: 'src/b.ts' },
        {
          lane: 'lane-a',
          other_lane: 'lane-c',
          my_path: 'src/only-a.ts',
          other_path: 'src/only-a.ts',
        },
      ]),
    );
    // lane-a's "src" also prefix-overlaps lane-c's "src/only-a.ts"; lane-b and
    // lane-c do not overlap, and stale lane-old is excluded entirely.
    expect(status.overlaps).toHaveLength(3);
    expect(
      status.overlaps.some(
        (overlap) => overlap.lane === 'lane-old' || overlap.other_lane === 'lane-old',
      ),
    ).toBe(false);
  });

  it('returns only the last 20 broadcasts, in sequence order', () => {
    const dir = makeSyncDir();
    for (let i = 1; i <= 25; i += 1) {
      publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: `n${i}`, now: T0 });
    }

    const status = getSyncStatus(dir, { now: T0 });

    expect(status.broadcasts).toHaveLength(20);
    expect(status.broadcasts.map((broadcast) => broadcast.seq)).toEqual(
      Array.from({ length: 20 }, (_value, index) => index + 6),
    );
  });
});

describe('events ledger read errors', () => {
  it('returns an empty ledger only for ENOENT', () => {
    const dir = makeSyncDir();

    expect(pollSync(dir, { lane: 'lane-a', now: T0 }).events).toEqual([]);
    expect(getSyncStatus(dir, { now: T0 }).broadcasts).toEqual([]);
    expect(
      publishBroadcast(dir, { lane: 'lane-a', kind: 'note', summary: 'first', now: T0 }).seq,
    ).toBe(1);
  });

  it('pollSync throws with the ledger path on a non-ENOENT read error and does not change the cursor', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });
    expect(pollSync(dir, { lane: 'lane-a', now: T0 }).cursor).toBe(2);
    expect(readJson(cursorFile(dir, 'lane-a'))).toEqual({ last_seq: 2 });

    const eventsPath = eventsFile(dir);
    replaceEventsWithDirectory(dir);

    expect(() => pollSync(dir, { lane: 'lane-a', now: T0 })).toThrow(eventsPath);
    expect(() => pollSync(dir, { lane: 'lane-a', advanceCursor: false, now: T0 })).toThrow(
      eventsPath,
    );
    // The cursor must not regress to 0 (or move at all) on a read error.
    expect(readJson(cursorFile(dir, 'lane-a'))).toEqual({ last_seq: 2 });
  });

  it('publishBroadcast throws with the ledger path on a non-ENOENT read error and appends nothing', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });

    const eventsPath = eventsFile(dir);
    const originalContent = replaceEventsWithDirectory(dir);

    expect(() =>
      publishBroadcast(dir, {
        lane: 'lane-a',
        kind: 'note',
        summary: 'must not be appended',
        now: T0,
      }),
    ).toThrow(eventsPath);
    // Nothing was appended: the ledger is still the replacement directory.
    expect(statSync(eventsPath).isDirectory()).toBe(true);
    expect(readdirSync(eventsPath)).toEqual([]);

    // After restoring the ledger, the next sequence continues from the
    // existing events instead of reusing seq 1.
    rmSync(eventsPath, { recursive: true, force: true });
    writeFileSync(eventsPath, originalContent, 'utf8');
    const next = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'after recovery',
      now: T0,
    });
    expect(next.seq).toBe(3);
    expect(getSyncStatus(dir, { now: T0 }).broadcasts.map((b) => b.seq)).toEqual([1, 2, 3]);
  });

  it('getSyncStatus throws with the ledger path on a non-ENOENT read error', () => {
    const dir = makeSyncDir();
    mkdirSync(eventsFile(dir), { recursive: true });

    expect(() => getSyncStatus(dir, { now: T0 })).toThrow(eventsFile(dir));
  });
});

describe('corrupt files', () => {
  it('ignores corrupt claim files in status, claiming, and polling', () => {
    const dir = makeSyncDir();
    mkdirSync(path.join(dir, 'claims'), { recursive: true });
    writeFileSync(claimFile(dir, 'garbage'), 'this is not json\n', 'utf8');
    writeFileSync(claimFile(dir, 'wrong-shape'), '{"lane": 42}\n', 'utf8');
    seedClaimFile(dir, 'mismatch', validClaim({ lane: 'someone-else', paths: ['src'] }));
    seedClaimFile(dir, 'traversal', validClaim({ lane: 'traversal', paths: ['../evil.ts'] }));
    seedClaimFile(dir, 'lane-b', validClaim({ lane: 'lane-b', paths: ['src'] }));

    const status = getSyncStatus(dir, { now: T0 });
    expect(status.active_claims.map((claim) => claim.lane)).toEqual(['lane-b']);
    expect(status.stale_count).toBe(0);

    const claiming = claimLane(dir, { lane: 'lane-a', paths: ['src/a.ts'], now: T0 });
    expect(claiming.overlaps).toEqual([
      { other_lane: 'lane-b', my_path: 'src/a.ts', other_path: 'src' },
    ]);

    const poll = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(poll.active_lanes.map((claim) => claim.lane)).toEqual(['lane-a', 'lane-b']);
  });

  it('skips malformed event lines and derives the next sequence from valid events', () => {
    const dir = makeSyncDir();
    const valid = (seq: number, summary: string) => ({
      id: `id-${seq}`,
      seq,
      lane: 'lane-b',
      kind: 'note',
      summary,
      paths: [],
      symbols: [],
      created_at: T0,
    });
    writeFileSync(
      path.join(dir, 'events.ndjson'),
      `${[
        JSON.stringify(valid(41, 'forty-one')),
        '{not json',
        '',
        JSON.stringify(valid(40, 'forty')),
        JSON.stringify({ ...valid(999, 'bad kind'), kind: 'bogus' }),
        JSON.stringify({ ...valid(998, 'bad lane'), lane: '../evil' }),
        JSON.stringify({ ...valid(997, 'bad seq'), seq: '997' }),
        JSON.stringify(['not', 'an', 'object']),
      ].join('\n')}\n`,
      'utf8',
    );

    const poll = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(poll.events.map((event) => event.seq)).toEqual([40, 41]);
    expect(poll.cursor).toBe(41);

    const next = publishBroadcast(dir, {
      lane: 'lane-a',
      kind: 'note',
      summary: 'next',
      now: T0,
    });
    expect(next.seq).toBe(42);
    expect(getSyncStatus(dir, { now: T0 }).broadcasts.map((b) => b.seq)).toEqual([40, 41, 42]);
  });

  it('treats a corrupt cursor as zero and overwrites it when advancing', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    mkdirSync(path.join(dir, 'cursors'), { recursive: true });
    writeFileSync(cursorFile(dir, 'lane-a'), 'garbage{{{\n', 'utf8');

    const poll = pollSync(dir, { lane: 'lane-a', now: T0 });
    expect(poll.events.map((event) => event.summary)).toEqual(['one']);
    expect(poll.cursor).toBe(1);
    expect(readJson(cursorFile(dir, 'lane-a'))).toEqual({ last_seq: 1 });
  });

  it('treats legacy cursor formats as corrupt', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });
    mkdirSync(path.join(dir, 'cursors'), { recursive: true });

    const legacyCursors = [
      '1\n',
      `${JSON.stringify({ cursor: 1 })}\n`,
      `${JSON.stringify({ seq: 1 })}\n`,
      `${JSON.stringify({ lane: 'lane-a', cursor: 1, seq: 1, updated_at: T0 })}\n`,
      `${JSON.stringify({ lane: 'lane-other', last_seq: '2', updated_at: T0 })}\n`,
    ];
    for (const legacy of legacyCursors) {
      writeFileSync(cursorFile(dir, 'lane-a'), legacy, 'utf8');
      const poll = pollSync(dir, { lane: 'lane-a', advanceCursor: false, now: T0 });
      expect(poll.events).toHaveLength(2);
      expect(poll.cursor).toBe(0);
    }
  });

  it('accepts a {last_seq} cursor file', () => {
    const dir = makeSyncDir();
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'two', now: T0 });
    mkdirSync(path.join(dir, 'cursors'), { recursive: true });
    writeFileSync(cursorFile(dir, 'lane-a'), `${JSON.stringify({ last_seq: 1 })}\n`, 'utf8');

    const poll = pollSync(dir, { lane: 'lane-a', advanceCursor: false, now: T0 });
    expect(poll.events.map((event) => event.summary)).toEqual(['two']);
    expect(poll.cursor).toBe(1);
  });
});

describe('releaseLane', () => {
  it('removes only the exact lane claim and cursor', () => {
    const dir = makeSyncDir();
    claimLane(dir, { lane: 'lane-a', paths: ['src/a.ts'], now: T0 });
    claimLane(dir, { lane: 'lane-b', paths: ['src/b.ts'], now: T0 });
    publishBroadcast(dir, { lane: 'lane-b', kind: 'note', summary: 'one', now: T0 });
    pollSync(dir, { lane: 'lane-a', now: T0 });
    pollSync(dir, { lane: 'lane-b', now: T0 });
    expect(existsSync(claimFile(dir, 'lane-a'))).toBe(true);
    expect(existsSync(cursorFile(dir, 'lane-a'))).toBe(true);

    expect(releaseLane(dir, { lane: 'lane-a' })).toBe(true);

    expect(existsSync(claimFile(dir, 'lane-a'))).toBe(false);
    expect(existsSync(cursorFile(dir, 'lane-a'))).toBe(false);
    expect(existsSync(claimFile(dir, 'lane-b'))).toBe(true);
    expect(existsSync(cursorFile(dir, 'lane-b'))).toBe(true);
    expect(getSyncStatus(dir, { now: T0 }).active_claims.map((c) => c.lane)).toEqual(['lane-b']);
  });

  it('is a no-op for a missing lane and accepts a bare lane string', () => {
    const dir = makeSyncDir();
    expect(releaseLane(dir, 'lane-missing')).toBe(false);
    expect(releaseLane(path.join(dir, 'no-such-dir'), { lane: 'lane-a' })).toBe(false);
  });

  it('does not follow traversal lane IDs or delete unrecognized files', () => {
    const dir = makeSyncDir();
    const victim = path.join(dir, 'victim.json');
    writeFileSync(victim, '{"keep":true}\n', 'utf8');
    expect(() => releaseLane(dir, { lane: '../victim' })).toThrow(/unsafe lane ID/);
    expect(readFileSync(victim, 'utf8')).toContain('"keep":true');

    mkdirSync(path.join(dir, 'claims'), { recursive: true });
    writeFileSync(claimFile(dir, 'lane-a'), 'not a recognized claim\n', 'utf8');
    expect(releaseLane(dir, { lane: 'lane-a' })).toBe(false);
    expect(existsSync(claimFile(dir, 'lane-a'))).toBe(true);
  });
});
