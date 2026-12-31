import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import {
  readMachineCoordinatorStatus,
  runCommandWithMachineSlot,
  withMachineSlot,
  withQuiesce,
} from '@intentmeans/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';

const tmpRoots: string[] = [];

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmpRoot(prefix = 'machine-coordinator-test-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function writeHolder(
  root: string,
  pool: string,
  index: number,
  holder: Record<string, unknown>,
): string {
  const dir = path.join(root, pool);
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `slot-${index}.json`);
  writeFileSync(filePath, `${JSON.stringify(holder)}\n`, 'utf8');
  return filePath;
}

function deadPid(): number {
  return 999_999;
}

function runNodeScriptAsync(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        reject(new Error(`child exited with ${code}: ${Buffer.concat(errors).toString('utf8')}`));
      }
    });
  });
}

/**
 * Runs a real foreign child process asking for a slot. The child strips the
 * quiesce bypass (empty env option, plus removed inherited markers) and
 * reports GRANTED or BLOCKED on stdout; it always exits 0.
 */
function runForeignSlotAttempt(
  root: string,
  pool: string,
  waitTimeoutMs: number,
): Promise<{ granted: boolean; output: string }> {
  const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
  const script = `
    const { withMachineSlot } = await import(${JSON.stringify(moduleUrl)});
    try {
      await withMachineSlot(${JSON.stringify(pool)}, ${JSON.stringify(`foreign-${pool}`)}, async () => undefined, {
        lockRoot: ${JSON.stringify(root)},
        env: {},
        poolSizes: { heavy: 1 },
        pollIntervalMs: 10,
        waitTimeoutMs: ${waitTimeoutMs},
      });
      process.stdout.write('GRANTED');
    } catch (error) {
      process.stdout.write('BLOCKED:' + (error?.name ?? 'Error') + ':' + (error?.code ?? ''));
    }
  `;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.INTENTMEANS_QUIESCE_HELD;
  delete env.OPENCLINXR_HEAVY_SLOT_HELD;
  for (const key of Object.keys(env)) {
    if (key.startsWith('INTENTMEANS_SLOT_HELD_')) {
      delete env[key];
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env,
      stdio: 'pipe',
    });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(
          new Error(`foreign child exited with ${code}: ${Buffer.concat(errors).toString('utf8')}`),
        );
        return;
      }
      const output = Buffer.concat(chunks).toString('utf8');
      resolve({ granted: output.includes('GRANTED'), output });
    });
  });
}

function runNodeScript(script: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { env, stdio: 'pipe' });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        reject(new Error(`child exited with ${code}`));
      }
    });
  });
}

type CoordinatorOptions = Exclude<
  NonNullable<Parameters<typeof readMachineCoordinatorStatus>[0]>,
  string
>;

const lockRootFor = (options: CoordinatorOptions) => readMachineCoordinatorStatus(options).root;

/** The size reported for a pool whose directory already exists. */
function poolSize(pool: string, options: CoordinatorOptions): number | undefined {
  const lockRoot = makeTmpRoot();
  mkdirSync(path.join(lockRoot, pool));
  return readMachineCoordinatorStatus({ ...options, lockRoot }).pools.find(
    (entry) => entry.pool === pool,
  )?.size;
}

describe('lock root and pool sizes', () => {
  it('respects explicit lockRoot, then INTENTMEANS_LOCK_ROOT, then OPENCLINXR_LOCK_ROOT', () => {
    const base = makeTmpRoot();
    const explicit = path.join(base, 'explicit-locks');
    const intentMeans = path.join(base, 'intentmeans-locks');
    const openClinXR = path.join(base, 'openclinxr-locks');
    const env = {
      INTENTMEANS_LOCK_ROOT: intentMeans,
      OPENCLINXR_LOCK_ROOT: openClinXR,
    };
    expect(lockRootFor({ lockRoot: explicit, env, homedir: base })).toBe(explicit);
    expect(lockRootFor({ env, homedir: base })).toBe(intentMeans);
    expect(lockRootFor({ env: { OPENCLINXR_LOCK_ROOT: openClinXR }, homedir: base })).toBe(
      openClinXR,
    );
    expect(
      lockRootFor({
        env: { OPENCLINXR_LOCK_ROOT: openClinXR },
        homedir: base,
        interopOpenClinXR: false,
      }),
    ).toBe(path.join(base, '.intentmeans', 'locks'));
  });

  it('uses an existing ~/.openclinxr/locks directory by default', () => {
    const home = makeTmpRoot('machine-coordinator-home-');
    const openClinXR = path.join(home, '.openclinxr', 'locks');
    expect(lockRootFor({ env: {}, homedir: home })).toBe(path.join(home, '.intentmeans', 'locks'));
    mkdirSync(openClinXR, { recursive: true });
    expect(lockRootFor({ env: {}, homedir: home })).toBe(openClinXR);
  });

  it('resolves pool sizes from defaults, env overrides, then explicit options', () => {
    expect(poolSize('heavy', { env: {} })).toBe(2);
    expect(poolSize('blender', { env: {} })).toBe(2);
    expect(poolSize('browser-capture', { env: {} })).toBe(1);
    expect(poolSize('xr-headset', { env: {} })).toBe(1);
    expect(poolSize('custom-pool', { env: {} })).toBe(1);
    expect(poolSize('heavy', { env: { INTENTMEANS_SLOTS_HEAVY: '5' } })).toBe(5);
    expect(
      poolSize('browser-capture', {
        env: { OPENCLINXR_SLOTS_BROWSER_CAPTURE: '3' },
      }),
    ).toBe(3);
    expect(
      poolSize('heavy', {
        env: { INTENTMEANS_SLOTS_HEAVY: '5' },
        poolSizes: { heavy: 7 },
      }),
    ).toBe(7);
  });

  it('caps job width and builds slot child env without clobbering preset values', async () => {
    const lockRoot = makeTmpRoot();
    const childEnv = async (pool: string, cores: number, env: NodeJS.ProcessEnv = {}) => {
      const result = await runCommandWithMachineSlot({
        lockRoot,
        poolSizes: { heavy: 2 },
        pool,
        cores,
        env,
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
        stdio: 'pipe',
      });
      return JSON.parse(result.stdout ?? '{}') as Record<string, string>;
    };
    expect((await childEnv('heavy', 8)).TURBO_CONCURRENCY).toBe('4');
    expect((await childEnv('heavy', 3)).TURBO_CONCURRENCY).toBe('1');
    expect((await childEnv('heavy', 0)).TURBO_CONCURRENCY).toBe('1');
    const env = await withQuiesce('test', () => childEnv('heavy', 8, { TURBO_CONCURRENCY: '9' }), {
      lockRoot,
      env: {},
    });
    expect(env.TURBO_CONCURRENCY).toBe('9');
    expect(env.CELLIX_VITEST_MAX_WORKERS).toBe('4');
    expect(env.VITEST_MAX_WORKERS).toBe('4');
    expect(env.INTENTMEANS_SLOT_HELD_HEAVY).toBe('1');
    expect(env.OPENCLINXR_HEAVY_SLOT_HELD).toBe('1');
    expect(env.INTENTMEANS_QUIESCE_HELD).toBeTruthy();
    const gpuEnv = await childEnv('gpu', 8);
    expect(gpuEnv.TURBO_CONCURRENCY).toBeUndefined();
    expect(gpuEnv.INTENTMEANS_SLOT_HELD_GPU).toBe('1');
  });
});

describe('machine slot coordination', () => {
  it('serializes concurrent callers FIFO on a size-1 pool and writes OpenClinXR holder files', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
    };
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    let observedHolder: Record<string, unknown> | null = null;

    const run = (label: string, holdMs: number) =>
      withMachineSlot(
        'heavy',
        label,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          events.push(`start:${label}`);
          if (label === 'first') {
            const raw = readFileSync(path.join(root, 'heavy', 'slot-0.json'), 'utf8');
            observedHolder = JSON.parse(raw) as Record<string, unknown>;
          }
          await delay(holdMs);
          events.push(`end:${label}`);
          active -= 1;
        },
        { ...options, waitTimeoutMs: 2000 },
      );

    await Promise.all([run('first', 45), run('second', 25), run('third', 5)]);

    expect(events).toEqual([
      'start:first',
      'end:first',
      'start:second',
      'end:second',
      'start:third',
      'end:third',
    ]);
    expect(maxActive).toBe(1);
    expect(observedHolder).toMatchObject({
      pid: process.pid,
      hostname: hostname(),
      label: 'first',
      cwd: expect.any(String),
      token: expect.any(String),
    });
    expect(observedHolder).not.toHaveProperty('expiresAt');
    expect(existsSync(path.join(root, 'heavy', 'slot-0.json'))).toBe(false);
    const usageLines = readFileSync(path.join(root, 'usage.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(usageLines).toHaveLength(3);
    expect(usageLines[0]).toMatchObject({ pool: 'heavy', label: 'first', exit: 'ok' });
    expect(typeof usageLines[0]?.heldMs).toBe('number');
  });

  it('keeps same-millisecond queue tickets in enqueue order (regression: fixed clock)', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const fixedNow = 1_700_000_000_000;
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
      now: () => fixedNow,
      pollIntervalMs: 5,
      waitTimeoutMs: 2000,
    };

    // Hold the only slot so all waiters queue up at the same millisecond.
    writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date(fixedNow).toISOString(),
      cwd: '/holder',
      label: 'holder',
      token: 'holder-token',
    });

    const events: string[] = [];
    const labels = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
    const waiters: Promise<void>[] = [];
    for (let index = 0; index < labels.length; index += 1) {
      if (index > 0) {
        await delay(15);
      }
      const label = labels[index] ?? `label-${index}`;
      waiters.push(
        withMachineSlot(
          'heavy',
          label,
          async () => {
            events.push(label);
          },
          options,
        ),
      );
    }

    // Ensure all tickets are enqueued before releasing the holder.
    await delay(40);
    const queueDir = path.join(root, 'heavy', 'queue');
    const names = existsSync(queueDir)
      ? readdirSync(queueDir).filter((name) => name.endsWith('.json'))
      : [];
    expect(names).toHaveLength(labels.length);
    // All tickets share the same millisecond (the fixed clock).
    for (const name of names) {
      expect(name.startsWith(`${String(fixedNow).padStart(13, '0')}-`)).toBe(true);
      // New format includes a monotonic sequence segment: <ms>-<seq>-<pid>-<uuid>.json
      // (legacy same-ms names lacked seq and sorted by random UUID).
      expect(name).toMatch(/^\d{13}-\d+-\d+-[0-9a-f-]{36}\.json$/);
    }

    rmSync(path.join(root, 'heavy', 'slot-0.json'), { force: true });
    await Promise.all(waiters);

    expect(events).toEqual(labels);
  });

  it('never hands out duplicate sequences when a stale .seq.lock is left behind by a paused holder', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const fixedNow = 1_700_000_000_000;
    writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date(fixedNow).toISOString(),
      cwd: '/holder',
      label: 'holder',
      token: 'holder-token',
    });
    const queueDir = path.join(root, 'heavy', 'queue');
    mkdirSync(queueDir, { recursive: true });
    // Legacy counter from before the marker-based allocator.
    writeFileSync(path.join(queueDir, '.seq'), '10\n', 'utf8');
    // Simulate a lock left by a holder that was paused for far longer than the old 10 s stale threshold.
    const staleLock = path.join(queueDir, '.seq.lock');
    mkdirSync(staleLock);
    const old = new Date(Date.now() - 120_000);
    utimesSync(staleLock, old, old);

    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    const childCount = 4;
    const perChild = 4;
    const children: Promise<string>[] = [];
    for (let index = 0; index < childCount; index += 1) {
      const script = `
        const { withMachineSlot } = await import(${JSON.stringify(moduleUrl)});
        const options = { lockRoot: ${JSON.stringify(root)}, env: {}, poolSizes: { heavy: 1 }, now: () => ${fixedNow}, pollIntervalMs: 5, waitTimeoutMs: 20000 };
        const pending = [];
        for (let i = 0; i < ${perChild}; i += 1) {
          pending.push(withMachineSlot('heavy', 'child-${index}-' + i, async () => undefined, options));
        }
        process.stdout.write('queued');
        await Promise.all(pending);
      `;
      children.push(runNodeScriptAsync(script));
    }

    const expected = childCount * perChild;
    const ticketSeqs = (): number[] =>
      readdirSync(queueDir)
        .filter((name) => /^\d{13}-\d+-\d+-[0-9a-f-]{36}\.json$/.test(name))
        .map((name) => Number(name.split('-')[1]));
    const deadline = Date.now() + 15_000;
    while (ticketSeqs().length < expected && Date.now() < deadline) {
      await delay(25);
    }
    const seqs = ticketSeqs().sort((a, b) => a - b);
    expect(seqs).toHaveLength(expected);
    expect(new Set(seqs).size).toBe(expected);
    // Continues from the legacy counter without reusing or skipping into duplicates.
    expect(seqs).toEqual(Array.from({ length: expected }, (_, i) => 11 + i));
    // The stale lock is ignored rather than fought over.
    expect(existsSync(staleLock)).toBe(true);
    // Legacy counter stays monotonic for older readers.
    expect(Number(readFileSync(path.join(queueDir, '.seq'), 'utf8').trim())).toBe(10 + expected);
    // Compaction keeps only the highest marker.
    const markers = readdirSync(path.join(queueDir, '.seq.d')).filter((name) =>
      /^\d{16}$/.test(name),
    );
    expect(markers).toEqual([String(10 + expected).padStart(16, '0')]);

    rmSync(path.join(root, 'heavy', 'slot-0.json'), { force: true });
    await Promise.all(children);
  }, 30_000);

  it('rejects a stale candidate resumed after its marker was issued and compacted (deterministic gate)', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const fixedNow = 1_700_000_000_000;
    writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date(fixedNow).toISOString(),
      cwd: '/holder',
      label: 'holder',
      token: 'holder-token',
    });
    const queueDir = path.join(root, 'heavy', 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(path.join(queueDir, '.seq'), '10\n', 'utf8');
    const gateDir = path.join(makeTmpRoot(), 'gate');
    mkdirSync(gateDir, { recursive: true });
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    const childScript = (label: string, count: number): string => `
      const { withMachineSlot } = await import(${JSON.stringify(moduleUrl)});
      const options = { lockRoot: ${JSON.stringify(root)}, env: {}, poolSizes: { heavy: 1 }, now: () => ${fixedNow}, pollIntervalMs: 5, waitTimeoutMs: 25000 };
      const pending = [];
      for (let i = 0; i < ${count}; i += 1) {
        pending.push(withMachineSlot('heavy', '${label}-' + i, async () => undefined, options));
      }
      await Promise.all(pending);
    `;
    const ticketSeqs = (): number[] =>
      readdirSync(queueDir)
        .filter((name) => /^\d{13}-\d+-\d+-[0-9a-f-]{36}\.json$/.test(name))
        .map((name) => Number(name.split('-')[1]))
        .sort((a, b) => a - b);
    const waitFor = async (predicate: () => boolean, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!predicate() && Date.now() < deadline) {
        await delay(10);
      }
    };

    // Paused allocator computes its candidate (11) and stops before claiming it.
    const paused = runNodeScriptAsync(
      `process.env.INTENTMEANS_QUEUE_SEQ_TEST_PAUSE_DIR = ${JSON.stringify(gateDir)};\n${childScript('paused', 1)}`,
    );
    await waitFor(() => existsSync(path.join(gateDir, 'arrived')), 15_000);
    expect(existsSync(path.join(gateDir, 'arrived'))).toBe(true);
    expect(ticketSeqs()).toEqual([]);

    // Other allocators issue 11 and 12; compaction removes marker 11.
    const others = [
      runNodeScriptAsync(childScript('other-a', 1)),
      runNodeScriptAsync(childScript('other-b', 1)),
    ];
    await waitFor(() => ticketSeqs().length >= 2, 15_000);
    expect(ticketSeqs()).toEqual([11, 12]);
    const markersWhilePaused = readdirSync(path.join(queueDir, '.seq.d')).filter((name) =>
      /^\d{16}$/.test(name),
    );
    expect(markersWhilePaused).toEqual(['0000000000000012']);

    // Resume the paused allocator: its stale claim of 11 must be rejected.
    writeFileSync(path.join(gateDir, 'release'), 'go\n', 'utf8');
    await waitFor(() => ticketSeqs().length >= 3, 15_000);
    expect(ticketSeqs()).toEqual([11, 12, 13]);

    rmSync(path.join(root, 'heavy', 'slot-0.json'), { force: true });
    await Promise.all([paused, ...others]);
  }, 40_000);

  it('keeps sequences unique and increasing when the legacy .seq counter is lost or regresses', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const fixedNow = 1_700_000_000_000;
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
      now: () => fixedNow,
      pollIntervalMs: 5,
      waitTimeoutMs: 5000,
    };
    writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date(fixedNow).toISOString(),
      cwd: '/holder',
      label: 'holder',
      token: 'holder-token',
    });
    const queueDir = path.join(root, 'heavy', 'queue');
    const seqOf = (label: string): number => {
      const name = readdirSync(queueDir).find((entry) => {
        if (!entry.endsWith('.json')) return false;
        const ticket = JSON.parse(readFileSync(path.join(queueDir, entry), 'utf8')) as {
          label?: string;
        };
        return ticket.label === label;
      });
      expect(name).toBeDefined();
      return Number((name ?? '').split('-')[1]);
    };

    const waiters: Promise<void>[] = [];
    waiters.push(withMachineSlot('heavy', 'w1', async () => undefined, options));
    await delay(30);
    expect(seqOf('w1')).toBe(1);

    // Lose the legacy counter entirely: the marker high-water mark must still advance.
    rmSync(path.join(queueDir, '.seq'), { force: true });
    waiters.push(withMachineSlot('heavy', 'w2', async () => undefined, options));
    await delay(30);
    expect(seqOf('w2')).toBe(2);

    // Regress the legacy counter (as a racing legacy writer could): no reuse.
    writeFileSync(path.join(queueDir, '.seq'), '0\n', 'utf8');
    waiters.push(withMachineSlot('heavy', 'w3', async () => undefined, options));
    await delay(30);
    expect(seqOf('w3')).toBe(3);

    rmSync(path.join(root, 'heavy', 'slot-0.json'), { force: true });
    await Promise.all(waiters);
  });

  it('reads legacy queue ticket file names alongside new-format tickets', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const fixedNow = 1_700_000_000_000;
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
      now: () => fixedNow,
      pollIntervalMs: 5,
      waitTimeoutMs: 500,
    };

    // Legacy live ticket blocks acquisition (proves it was read as a live waiter).
    const queueDir = path.join(root, 'heavy', 'queue');
    mkdirSync(queueDir, { recursive: true });
    const ms = String(fixedNow - 1000).padStart(13, '0');
    const legacyName = `${ms}-${process.pid}-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json`;
    writeFileSync(
      path.join(queueDir, legacyName),
      `${JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        createdAt: new Date(fixedNow - 1000).toISOString(),
        label: 'legacy-holder',
        cwd: '/legacy',
      })}\n`,
      'utf8',
    );

    await expect(
      withMachineSlot('heavy', 'blocked', async () => undefined, options),
    ).rejects.toMatchObject({ name: 'MachineSlotTimeoutError' });

    // Legacy dead ticket is pruned (proves it was read and classified).
    rmSync(path.join(queueDir, legacyName), { force: true });
    const deadLegacy = `${ms}-${deadPid()}-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.json`;
    writeFileSync(
      path.join(queueDir, deadLegacy),
      `${JSON.stringify({
        pid: deadPid(),
        hostname: hostname(),
        createdAt: new Date(fixedNow - 1000).toISOString(),
        label: 'legacy-dead',
        cwd: '/legacy',
      })}\n`,
      'utf8',
    );

    await withMachineSlot('heavy', 'after-dead-legacy', async () => undefined, {
      ...options,
      waitTimeoutMs: 1000,
    });
    expect(existsSync(path.join(queueDir, deadLegacy))).toBe(false);
  });

  it('reads a pre-existing OpenClinXR holder, blocks, then runs after it is removed', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
    };
    const holderPath = writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      cwd: '/external/openc',
      label: 'external-openc',
      token: 'external-token',
    });

    let ran = false;
    const pending = withMachineSlot(
      'heavy',
      'waiting-job',
      async () => {
        ran = true;
      },
      { ...options, waitTimeoutMs: 2000 },
    );
    await delay(40);
    expect(ran).toBe(false);
    const queueDir = path.join(root, 'heavy', 'queue');
    const ticketNames = readdirSync(queueDir).filter((name) => name.endsWith('.json'));
    expect(ticketNames).toHaveLength(1);
    expect(ticketNames[0]).toMatch(/^\d{13}-\d+-[0-9a-f-]+\.json$/);
    const ticket = JSON.parse(
      readFileSync(path.join(queueDir, ticketNames[0] ?? ''), 'utf8'),
    ) as Record<string, unknown>;
    expect(ticket).toMatchObject({
      pid: process.pid,
      hostname: hostname(),
      label: 'waiting-job',
    });
    expect(typeof ticket.createdAt).toBe('string');
    expect(typeof ticket.cwd).toBe('string');

    const status = readMachineCoordinatorStatus(options);
    expect(status.pools.find((pool) => pool.pool === 'heavy')).toMatchObject({
      size: 1,
      active: 1,
      waiting: 1,
    });

    rmSync(holderPath, { force: true });
    await pending;
    expect(ran).toBe(true);
  });

  it('reclaims a dead PID holder and swaps in a fresh token', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    writeHolder(root, 'heavy', 0, {
      pid: deadPid(),
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      cwd: '/dead/project',
      label: 'dead-holder',
      token: 'dead-token',
    });
    let insideToken: unknown;
    await withMachineSlot(
      'heavy',
      'reclaimer',
      async () => {
        const holder = JSON.parse(
          readFileSync(path.join(root, 'heavy', 'slot-0.json'), 'utf8'),
        ) as Record<string, unknown>;
        insideToken = holder.token;
        expect(holder.label).toBe('reclaimer');
      },
      { lockRoot: root, env: {}, poolSizes: { heavy: 1 }, waitTimeoutMs: 1000 },
    );
    expect(typeof insideToken).toBe('string');
    expect(insideToken).not.toBe('dead-token');
  });

  it('honours the unreadable grace window for corrupt holder files', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const slotDir = path.join(root, 'heavy');
    mkdirSync(slotDir, { recursive: true });
    const slotPath = path.join(slotDir, 'slot-0.json');

    writeFileSync(slotPath, 'this is not json', 'utf8');
    await expect(
      withMachineSlot('heavy', async () => undefined, {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        unreadableGraceMs: 60_000,
        waitTimeoutMs: 90,
      }),
    ).rejects.toMatchObject({ name: 'MachineSlotTimeoutError' });

    const old = new Date(Date.now() - 60_000);
    utimesSync(slotPath, old, old);
    await withMachineSlot('heavy', async () => undefined, {
      lockRoot: root,
      env: {},
      poolSizes: { heavy: 1 },
      unreadableGraceMs: 1000,
      waitTimeoutMs: 1000,
    });
    expect(existsSync(slotPath)).toBe(false);
  });

  it('times out without killing or removing a live holder', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const holderPath = writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      cwd: '/live/project',
      label: 'live-holder',
      token: 'live-token',
    });
    const before = readFileSync(holderPath, 'utf8');
    await expect(
      withMachineSlot('heavy', async () => undefined, {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        waitTimeoutMs: 100,
      }),
    ).rejects.toMatchObject({ name: 'MachineSlotTimeoutError' });
    expect(readFileSync(holderPath, 'utf8')).toBe(before);
    expect(isPidAliveForTest(process.pid)).toBe(true);
  });

  it('supports reentrant nested slots and propagates held env to child processes', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1, gpu: 1 },
      waitTimeoutMs: 1000,
    };
    const baselineSigintListeners = process.listenerCount('SIGINT');
    const baselineTurboConcurrency = process.env.TURBO_CONCURRENCY;
    const baselineHeavyHeld = process.env.INTENTMEANS_SLOT_HELD_HEAVY;
    const baselineOpenclinxrHeld = process.env.OPENCLINXR_HEAVY_SLOT_HELD;
    await withMachineSlot(
      'heavy',
      'outer',
      async () => {
        expect(process.listenerCount('SIGINT')).toBeGreaterThan(baselineSigintListeners);
        expect(process.env.INTENTMEANS_SLOT_HELD_HEAVY).toBe('1');
        expect(process.env.OPENCLINXR_HEAVY_SLOT_HELD).toBe('1');
        await withMachineSlot(
          'heavy',
          'inner-same-pool',
          async () => {
            expect(existsSync(path.join(root, 'heavy', 'slot-0.json'))).toBe(true);
          },
          options,
        );
        await withMachineSlot(
          'gpu',
          'inner-other-pool',
          async () => {
            expect(existsSync(path.join(root, 'gpu', 'slot-0.json'))).toBe(true);
          },
          options,
        );
        const output = await runNodeScript(
          "process.stdout.write([process.env.INTENTMEANS_SLOT_HELD_HEAVY, process.env.OPENCLINXR_HEAVY_SLOT_HELD, process.env.TURBO_CONCURRENCY ?? 'unset'].join('|'))",
          process.env,
        );
        expect(output).toBe(`1|1|${baselineTurboConcurrency ?? 'unset'}`);
      },
      options,
    );
    expect(process.listenerCount('SIGINT')).toBe(baselineSigintListeners);
    expect(process.env.INTENTMEANS_SLOT_HELD_HEAVY).toBe(baselineHeavyHeld);
    expect(process.env.OPENCLINXR_HEAVY_SLOT_HELD).toBe(baselineOpenclinxrHeld);
  });

  it('produces a secret-free capacity snapshot', async () => {
    const base = makeTmpRoot();
    const root = path.join(base, 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
      waitTimeoutMs: 2000,
    };
    const holderStarted = deferred<void>();
    const holderGate = deferred<void>();
    const holderPromise = withMachineSlot(
      'heavy',
      'capacity-holder',
      async () => {
        holderStarted.resolve();
        await holderGate.promise;
      },
      options,
    );
    await holderStarted.promise;
    const holder = JSON.parse(
      readFileSync(path.join(root, 'heavy', 'slot-0.json'), 'utf8'),
    ) as Record<string, unknown>;
    const waiterPromise = withMachineSlot(
      'heavy',
      'capacity-waiter',
      async () => undefined,
      options,
    );
    await delay(50);
    const status = readMachineCoordinatorStatus(options);
    expect(status.root).toBe(root);
    expect(status.interopOpenClinXR).toBe(true);
    expect(status.quiesce).toBeNull();
    expect(status.capacity.cpuCount).toBeGreaterThanOrEqual(1);
    expect(status.capacity.totalMemMb).toBeGreaterThan(0);
    expect(status.capacity.freeMemMb).toBeGreaterThanOrEqual(0);
    expect(typeof status.capacity.loadAvg1m).toBe('number');
    expect(Number.isNaN(Date.parse(status.capacity.updatedAt))).toBe(false);
    expect(status.capacity.activeSlots).toBe(1);
    expect(status.capacity.waitingJobs).toBeGreaterThanOrEqual(1);
    expect(status.capacity.quiesced).toBe(false);
    expect(status.capacity.pools).toContainEqual(
      expect.objectContaining({ pool: 'heavy', size: 1, active: 1, waiting: 1 }),
    );
    const serialized = JSON.stringify(status.capacity);
    expect(serialized).not.toContain(String(holder.token));
    expect(serialized).not.toContain('capacity-holder');
    holderGate.resolve();
    await holderPromise;
    await waiterPromise;
  });
});

function isPidAliveForTest(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('quiesce (still-state) coordination', () => {
  it('drains running jobs, blocks new admission, claims barrier slots, then releases cleanly', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1, gpu: 1 },
      waitTimeoutMs: 3000,
    };
    const events: string[] = [];
    const firstGate = deferred<void>();
    const firstStarted = deferred<void>();

    const firstJob = withMachineSlot(
      'heavy',
      'first-job',
      async () => {
        firstStarted.resolve();
        await firstGate.promise;
        events.push('first-end');
      },
      options,
    );
    await firstStarted.promise;

    const quiescePromise = withQuiesce(
      {
        ...options,
        label: 'perf-run',
        drainTimeoutMs: 3000,
      },
      async () => {
        events.push('quiesce-callback');
        const status = readMachineCoordinatorStatus(options);
        expect(status.quiesce?.state).toBe('active');
        expect(status.capacity.quiesced).toBe(true);
        const heavyHolder = JSON.parse(
          readFileSync(path.join(root, 'heavy', 'slot-0.json'), 'utf8'),
        ) as Record<string, unknown>;
        const gpuHolder = JSON.parse(
          readFileSync(path.join(root, 'gpu', 'slot-0.json'), 'utf8'),
        ) as Record<string, unknown>;
        expect(heavyHolder.label).toBe('quiesce:perf-run');
        expect(gpuHolder.label).toBe('quiesce:perf-run');
        expect(events).toContain('first-end');
        expect(events).not.toContain('new-job');
        await withMachineSlot(
          'heavy',
          'inside-quiesce',
          async () => {
            events.push('inside-quiesce-slot');
          },
          options,
        );
      },
    );

    await delay(70);
    const drainingStatus = readMachineCoordinatorStatus(options);
    expect(drainingStatus.quiesce?.state).toBe('draining');

    const newJob = withMachineSlot(
      'heavy',
      'new-job',
      async () => {
        events.push('new-job');
      },
      options,
    );
    await delay(70);
    expect(events).not.toContain('new-job');

    firstGate.resolve();
    await quiescePromise;
    expect(events).toContain('quiesce-callback');
    expect(events).not.toContain('new-job');
    await newJob;
    expect(events.indexOf('first-end')).toBeLessThan(events.indexOf('quiesce-callback'));
    expect(events.indexOf('quiesce-callback')).toBeLessThan(events.indexOf('new-job'));
    await firstJob;

    const finalStatus = readMachineCoordinatorStatus(options);
    expect(finalStatus.quiesce).toBeNull();
    expect(existsSync(path.join(root, 'quiesce', 'active.json'))).toBe(false);
  });

  it('serializes two concurrent quiesce requests without deadlock', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1 },
      waitTimeoutMs: 3000,
      drainTimeoutMs: 3000,
    };
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const runQuiesce = (label: string) =>
      withQuiesce({ ...options, label }, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${label}`);
        await delay(60);
        events.push(`end:${label}`);
        active -= 1;
      });
    await Promise.all([runQuiesce('first-quiesce'), runQuiesce('second-quiesce')]);
    expect(events).toEqual([
      'start:first-quiesce',
      'end:first-quiesce',
      'start:second-quiesce',
      'end:second-quiesce',
    ]);
    expect(maxActive).toBe(1);
  });

  it('recovers from an expired quiesce holder with a live PID', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const quiesceDir = path.join(root, 'quiesce');
    mkdirSync(quiesceDir, { recursive: true });
    writeFileSync(
      path.join(quiesceDir, 'active.json'),
      `${JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() - 1000).toISOString(),
        label: 'wedged-quiesce',
        cwd: '/wedged',
        token: 'stale-token',
        state: 'active',
        pools: ['heavy'],
      })}\n`,
      'utf8',
    );
    let ran = false;
    await withQuiesce(
      {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        label: 'recovery-run',
        waitTimeoutMs: 2000,
        drainTimeoutMs: 2000,
      },
      async () => {
        ran = true;
      },
    );
    expect(ran).toBe(true);
    expect(existsSync(path.join(quiesceDir, 'active.json'))).toBe(false);
  });

  it('fails drain cleanly, releasing barrier slots and active.json, without touching foreign holders', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 1, gpu: 1 },
    };
    const foreignHolderPath = writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      cwd: '/foreign/job',
      label: 'foreign-job',
      token: 'foreign-token',
    });
    const before = readFileSync(foreignHolderPath, 'utf8');
    await expect(
      withQuiesce(
        { ...options, label: 'blocked-perf', waitTimeoutMs: 2000, drainTimeoutMs: 150 },
        async () => undefined,
      ),
    ).rejects.toMatchObject({ name: 'MachineSlotTimeoutError' });
    expect(readFileSync(foreignHolderPath, 'utf8')).toBe(before);
    expect(existsSync(path.join(root, 'quiesce', 'active.json'))).toBe(false);
    expect(existsSync(path.join(root, 'gpu', 'slot-0.json'))).toBe(false);
    expect(readMachineCoordinatorStatus(options).quiesce).toBeNull();
  });

  it('keeps exclusivity past the original TTL in known and new pools (foreign child processes)', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const activePath = path.join(root, 'quiesce', 'active.json');
    const readActive = (): Record<string, unknown> =>
      JSON.parse(readFileSync(activePath, 'utf8')) as Record<string, unknown>;

    await withQuiesce(
      {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        label: 'long-benchmark',
        ttlMs: 3000,
        drainTimeoutMs: 3000,
        waitTimeoutMs: 3000,
      },
      async () => {
        const initialExpiresAt = String(readActive().expiresAt ?? '');
        expect(initialExpiresAt).not.toBe('');
        // Outlive the original TTL by more than 2x.
        await delay(7000);
        const renewedExpiresAt = String(readActive().expiresAt ?? '');
        expect(Date.parse(renewedExpiresAt)).toBeGreaterThan(Date.parse(initialExpiresAt));
        const status = readMachineCoordinatorStatus({ lockRoot: root, env: {} });
        expect(status.quiesce?.expiresAt).toBe(renewedExpiresAt);

        const heavyAttempt = await runForeignSlotAttempt(root, 'heavy', 400);
        expect(heavyAttempt.granted).toBe(false);
        expect(heavyAttempt.output).toContain('BLOCKED');

        // custompool was not part of the drain; it must still be blocked.
        const customAttempt = await runForeignSlotAttempt(root, 'custompool', 400);
        expect(customAttempt.granted).toBe(false);
        expect(customAttempt.output).toContain('BLOCKED');
      },
    );

    // Release stops renewal: active.json is gone and stays gone.
    expect(existsSync(activePath)).toBe(false);
    await delay(1500);
    expect(existsSync(activePath)).toBe(false);

    const after = await runForeignSlotAttempt(root, 'custompool', 5000);
    expect(after.granted).toBe(true);
    expect(after.output).toContain('GRANTED');
  }, 60_000);

  it('stops lease renewal when the callback throws and never recreates active.json', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const activePath = path.join(root, 'quiesce', 'active.json');
    await expect(
      withQuiesce(
        {
          lockRoot: root,
          env: {},
          poolSizes: { heavy: 1 },
          label: 'throwing-benchmark',
          ttlMs: 3000,
          drainTimeoutMs: 2000,
        },
        async () => {
          await delay(1200);
          throw new Error('callback failed');
        },
      ),
    ).rejects.toThrow('callback failed');
    expect(existsSync(activePath)).toBe(false);
    await delay(1500);
    expect(existsSync(activePath)).toBe(false);
  }, 15_000);

  it('stops renewal without overwriting a foreign holder when the token no longer matches', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const activePath = path.join(root, 'quiesce', 'active.json');
    const stderrWrites: string[] = [];
    await withQuiesce(
      {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        label: 'mismatch-benchmark',
        ttlMs: 3000,
        drainTimeoutMs: 2000,
      },
      async () => {
        await delay(1200);
        const foreignRaw = `${JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          startedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          label: 'foreign-holder',
          cwd: '/foreign',
          token: 'foreign-token',
          state: 'active',
          pools: ['heavy'],
        })}\n`;
        writeFileSync(activePath, foreignRaw, 'utf8');
        const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
          ...args: unknown[]
        ) => {
          stderrWrites.push(String(args[0]));
          return true;
        }) as never);
        try {
          await delay(2500);
        } finally {
          writeSpy.mockRestore();
        }
        // Renewal must not overwrite the foreign holder's file.
        expect(readFileSync(activePath, 'utf8')).toBe(foreignRaw);
        expect(stderrWrites.filter((line) => line.includes('ownership lost'))).toHaveLength(1);
      },
    );
    // Token-verified release must not delete the foreign file either.
    expect(readFileSync(activePath, 'utf8')).toContain('foreign-token');
  }, 15_000);

  it('does not renew an explicit absolute expiresAt deadline', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const activePath = path.join(root, 'quiesce', 'active.json');
    const deadline = new Date(Date.now() + 3000).toISOString();
    await withQuiesce(
      {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        label: 'hard-deadline',
        expiresAt: deadline,
        drainTimeoutMs: 3000,
      },
      async () => {
        const initial = JSON.parse(readFileSync(activePath, 'utf8')) as Record<string, unknown>;
        expect(initial.expiresAt).toBe(deadline);
        await delay(3500);
        const later = JSON.parse(readFileSync(activePath, 'utf8')) as Record<string, unknown>;
        expect(later.expiresAt).toBe(deadline);
        expect(readMachineCoordinatorStatus({ lockRoot: root, env: {} }).quiesce).toBeNull();
      },
    );
    expect(existsSync(activePath)).toBe(false);
  }, 15_000);

  it('reports ownership lost when the lease expired before the renewal timer ran', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const activePath = path.join(root, 'quiesce', 'active.json');
    const stderrWrites: string[] = [];
    await withQuiesce(
      {
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        label: 'stalled-benchmark',
        ttlMs: 3000,
        drainTimeoutMs: 3000,
      },
      async () => {
        const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
          ...args: unknown[]
        ) => {
          stderrWrites.push(String(args[0]));
          return true;
        }) as never);
        try {
          // Stall the event loop past the TTL so no renewal can run in time.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
          const expired = readFileSync(activePath, 'utf8');
          await delay(2500);
          expect(readFileSync(activePath, 'utf8')).toBe(expired);
        } finally {
          writeSpy.mockRestore();
        }
        expect(stderrWrites.filter((line) => line.includes('ownership lost'))).toHaveLength(1);
      },
    );
  }, 30_000);
});

describe('runCommandWithMachineSlot', () => {
  it('runs a command with capped child env, propagates exit codes, and logs usage', async () => {
    const root = path.join(makeTmpRoot(), 'locks');
    const options = {
      lockRoot: root,
      env: {} as NodeJS.ProcessEnv,
      poolSizes: { heavy: 2 },
      waitTimeoutMs: 2000,
      cores: 8,
    };
    const result = await runCommandWithMachineSlot({
      ...options,
      pool: 'heavy',
      label: 'command-job',
      command: process.execPath,
      args: [
        '-e',
        "process.stdout.write([process.env.TURBO_CONCURRENCY, process.env.INTENTMEANS_SLOT_HELD_HEAVY, process.env.OPENCLINXR_HEAVY_SLOT_HELD].join('|'))",
      ],
      stdio: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.pool).toBe('heavy');
    expect(result.quiesced).toBe(false);
    expect(result.slot).not.toBeNull();
    expect(result.waitedMs).toBeGreaterThanOrEqual(0);
    expect(result.heldMs).toBeGreaterThanOrEqual(0);
    expect(result.stdout).toBe('4|1|1');
    expect(existsSync(path.join(root, 'heavy', 'slot-0.json'))).toBe(false);

    const failed = await runCommandWithMachineSlot({
      ...options,
      pool: 'heavy',
      label: 'failing-job',
      command: process.execPath,
      args: ['-e', 'process.exit(3)'],
      stdio: 'pipe',
    });
    expect(failed.exitCode).toBe(3);

    const usageLines = readFileSync(path.join(root, 'usage.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(usageLines).toContainEqual(expect.objectContaining({ label: 'command-job', exit: 0 }));
    expect(usageLines).toContainEqual(expect.objectContaining({ label: 'failing-job', exit: 3 }));
  });

  it('times out waiting for a slot without running the command', async () => {
    const base = makeTmpRoot();
    const root = path.join(base, 'locks');
    writeHolder(root, 'heavy', 0, {
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      cwd: '/occupied',
      label: 'occupier',
      token: 'occupier-token',
    });
    const marker = path.join(base, 'should-not-exist.txt');
    await expect(
      runCommandWithMachineSlot({
        lockRoot: root,
        env: {},
        poolSizes: { heavy: 1 },
        waitTimeoutMs: 100,
        pool: 'heavy',
        label: 'blocked-command',
        command: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
        stdio: 'pipe',
      }),
    ).rejects.toMatchObject({ name: 'MachineSlotTimeoutError' });
    expect(existsSync(marker)).toBe(false);
  });
});
