import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  addPersistentProtectedPaths,
  cleanupManagedWorktrees,
  readPersistentProtectedPaths,
  removePersistentProtectedPaths,
} from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanEnv } from './helpers/parallel-integrate-fixture';

type CleanupReport = Awaited<ReturnType<typeof cleanupManagedWorktrees>>;

const tmpRoots: string[] = [];

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmpRoot(prefix = 'worktree-cleanup-test-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

const GIT_BIN =
  ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', '/bin/git'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/git';

function git(cwd: string, args: string[]): string {
  return execFileSync(GIT_BIN, args, {
    cwd,
    encoding: 'utf8',
    env: cleanEnv({
      GIT_AUTHOR_NAME: 'Worktree Cleanup Test',
      GIT_AUTHOR_EMAIL: 'worktree-cleanup@example.invalid',
      GIT_COMMITTER_NAME: 'Worktree Cleanup Test',
      GIT_COMMITTER_EMAIL: 'worktree-cleanup@example.invalid',
    }),
  });
}

interface Fixture {
  base: string;
  main: string;
  remote: string;
  managed: string;
  backups: string;
  locks: string;
  protectedFile: string;
}

function makeFixture(): Fixture {
  const base = makeTmpRoot();
  const main = path.join(base, 'main');
  const remote = path.join(base, 'remote.git');
  const managed = path.join(base, 'managed');
  mkdirSync(main, { recursive: true });
  mkdirSync(managed, { recursive: true });
  git(main, ['init', '-b', 'main']);
  git(main, ['config', 'user.email', 'worktree-cleanup@example.invalid']);
  git(main, ['config', 'user.name', 'Worktree Cleanup Test']);
  writeFileSync(path.join(main, '.gitignore'), '*.glb\n*.bin\nnode_modules/\n', 'utf8');
  writeFileSync(path.join(main, 'a.txt'), 'a-one\n', 'utf8');
  writeFileSync(path.join(main, 'b.txt'), 'b-one\n', 'utf8');
  git(main, ['add', '.']);
  git(main, ['commit', '-m', 'initial']);
  git(base, ['init', '--bare', '--initial-branch=main', remote]);
  git(main, ['remote', 'add', 'origin', remote]);
  git(main, ['push', '-u', 'origin', 'main']);
  return {
    base,
    main,
    remote,
    managed,
    backups: path.join(base, 'backups'),
    locks: path.join(base, 'locks'),
    protectedFile: path.join(base, 'protected-worktrees.json'),
  };
}

function addWorktree(fixture: Fixture, name: string, branch?: string): string {
  const target = path.join(fixture.managed, name);
  if (branch) {
    git(fixture.main, ['worktree', 'add', '-b', branch, target, 'HEAD']);
  } else {
    git(fixture.main, ['worktree', 'add', '--detach', target, 'HEAD']);
  }
  return target;
}

function normalizeTmpPath(input: string): string {
  return input.startsWith('/private/') ? input.slice('/private'.length) : input;
}

function entryFor(report: CleanupReport, targetPath: string): CleanupReport['results'][number] {
  const found = report.results.find(
    (entry) => normalizeTmpPath(entry.path) === normalizeTmpPath(targetPath),
  );
  if (!found) {
    throw new Error(
      `No cleanup entry for ${targetPath}; saw ${report.results.map((entry) => entry.path).join(', ')}`,
    );
  }
  return found;
}

function sha256Hex(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function killChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  child.kill('SIGKILL');
  await exited;
}

describe('worktree cleanup safety classifications', { timeout: 15_000 }, () => {
  it('defaults cleanup to dry-run and never deletes a clean worktree', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'clean-wt');

    const scanned = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    const scannedEntry = entryFor(scanned, worktree);
    expect(scannedEntry.classification).toBe('removable-clean');
    expect(scannedEntry.dirty).toBe(false);
    expect(scannedEntry.unpushedCommits).toBe(0);

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
    });
    expect(cleanup.dryRun).toBe(true);
    expect(entryFor(cleanup, worktree).classification).toBe('removable-clean');
    expect(entryFor(cleanup, worktree).removed).toBe(false);
    expect(existsSync(worktree)).toBe(true);
  });

  it('removes a clean detached worktree only when dryRun is false', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'clean-remove');
    mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
    writeFileSync(path.join(worktree, 'node_modules', 'cache.txt'), '12345', 'utf8');

    const scanned = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    const scannedEntry = entryFor(scanned, worktree);
    expect(scannedEntry.classification).toBe('removable-clean');
    expect(scannedEntry.regenerableBytes).toBeGreaterThanOrEqual(5);

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
    });
    const entry = entryFor(cleanup, worktree);
    expect(entry.removed).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(entry.backupPath).toBeUndefined();
    expect(git(fixture.main, ['worktree', 'list', '--porcelain'])).not.toContain(
      targetLine(worktree),
    );
  });

  it('refuses the main working copy and protected paths', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'protected-wt');
    const mainReal = fixture.main;

    const mainScan = await cleanupManagedWorktrees({
      managedRoots: [fixture.main],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    const mainEntry = entryFor(mainScan, mainReal);
    expect(mainEntry.classification).toBe('skip-main');
    expect(mainEntry.isMainWorkingCopy).toBe(true);

    const protectedScan = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      protectedPaths: [worktree],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(protectedScan, worktree).classification).toBe('skip-protected');

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.main, fixture.managed],
      protectedPaths: [worktree],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
    });
    expect(entryFor(cleanup, mainReal).removed).toBe(false);
    expect(entryFor(cleanup, worktree).removed).toBe(false);
    expect(existsSync(path.join(fixture.main, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(worktree, 'a.txt'))).toBe(true);
  });

  it('skips worktrees with an active compute-slot holder cwd inside them', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'active-wt');
    const holderDir = path.join(fixture.locks, 'heavy');
    mkdirSync(holderDir, { recursive: true });
    writeFileSync(
      path.join(holderDir, 'slot-0.json'),
      `${JSON.stringify({
        pid: process.pid,
        hostname: 'test-host',
        startedAt: new Date().toISOString(),
        cwd: path.join(worktree, 'subdir'),
        label: 'active-job',
        token: 'active-token',
      })}\n`,
      'utf8',
    );

    const byCoordinator = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(byCoordinator, worktree).classification).toBe('skip-active');

    const byActiveCwds = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      activeCwds: [worktree],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(byActiveCwds, worktree).classification).toBe('skip-active');
  });

  it('skips recent worktrees by default', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'recent-wt');
    const recent = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(recent, worktree).classification).toBe('skip-recent');

    const oldEnough = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(oldEnough, worktree).classification).toBe('removable-clean');
  });

  it('skips uncertain non-git directories, broken git dirs, and symlink escapes', async () => {
    const fixture = makeFixture();
    const plain = path.join(fixture.managed, 'plain-experiment');
    mkdirSync(plain, { recursive: true });
    writeFileSync(path.join(plain, 'notes.txt'), 'plain\n', 'utf8');

    const broken = path.join(fixture.managed, 'broken-worktree');
    mkdirSync(broken, { recursive: true });
    writeFileSync(path.join(broken, '.git'), 'gitdir: /definitely/missing/gitdir\n', 'utf8');

    const outside = path.join(fixture.base, 'outside-target');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'keep.txt'), 'keep\n', 'utf8');
    const escapeLink = path.join(fixture.managed, 'escape-link');
    symlinkSync(outside, escapeLink, 'dir');

    const report = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(report, plain).classification).toBe('skip-uncertain');
    expect(entryFor(report, broken).classification).toBe('skip-uncertain');
    const escapeEntry = report.results.find((entry) => entry.path.endsWith('escape-link'));
    expect(escapeEntry?.classification).toBe('skip-uncertain');
    expect(escapeEntry?.reasons).toContain('symlink-escapes-managed-root');

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
    });
    expect(entryFor(cleanup, plain).removed).toBe(false);
    expect(existsSync(path.join(plain, 'notes.txt'))).toBe(true);
    expect(existsSync(path.join(outside, 'keep.txt'))).toBe(true);
  });

  it('honours caller-provided preserveExtensions for ignored assets', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'custom-asset-wt');
    const assetBytes = Buffer.from([1, 2, 3, 4, 5, 6]);
    writeFileSync(path.join(worktree, 'data.bin'), assetBytes);

    const withoutPreserve = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    // Ignored files are always backed up, but only preserved extensions count as assets.
    const withoutEntry = entryFor(withoutPreserve, worktree);
    expect(withoutEntry.classification).toBe('removable-after-backup');
    expect(withoutEntry.ignoredFiles).toEqual(['data.bin']);
    expect(withoutEntry.nonRegenerableAssets).toEqual([]);

    const withPreserve = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      preserveExtensions: ['bin'],
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    const entry = entryFor(withPreserve, worktree);
    expect(entry.classification).toBe('removable-after-backup');
    expect(entry.nonRegenerableAssets).toContain('data.bin');
    expect(entry.nonRegenerableBytes).toBe(assetBytes.byteLength);
  });
});

describe('live-process detection (fail-safe)', { timeout: 20_000 }, () => {
  it('classifies a worktree with a live child cwd inside it as skip-active and never removes it', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'live-cwd-wt');
    const ready = path.join(fixture.base, 'live-cwd-ready.txt');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`,
      ],
      { cwd: worktree, stdio: 'ignore' },
    );
    try {
      await waitForFile(ready);
      const scanned = await cleanupManagedWorktrees({
        managedRoots: [fixture.managed],
        minAgeHours: 0,
        lockRoot: fixture.locks,
        protectedPathsFile: fixture.protectedFile,
      });
      const scannedEntry = entryFor(scanned, worktree);
      expect(scannedEntry.classification).toBe('skip-active');
      expect(scannedEntry.reasons.join(' ')).toMatch(/Live process active in worktree/);
      expect(scannedEntry.reasons.join(' ')).toContain(String(child.pid));

      const cleanup = await cleanupManagedWorktrees({
        managedRoots: [fixture.managed],
        minAgeHours: 0,
        lockRoot: fixture.locks,
        protectedPathsFile: fixture.protectedFile,
        backupRoot: fixture.backups,
        dryRun: false,
      });
      expect(entryFor(cleanup, worktree).classification).toBe('skip-active');
      expect(entryFor(cleanup, worktree).removed).toBe(false);
      expect(existsSync(worktree)).toBe(true);
    } finally {
      await killChild(child);
    }
  });

  it('classifies a worktree executing a live script from inside it as skip-active and never removes it', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'live-script-wt');
    const ready = path.join(fixture.base, 'live-script-ready.txt');
    const scriptPath = path.join(worktree, 'server.mjs');
    writeFileSync(
      scriptPath,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ready)}, 'ready');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const child = spawn(process.execPath, [scriptPath], {
      cwd: fixture.base,
      stdio: 'ignore',
    });
    try {
      await waitForFile(ready);
      const scanned = await cleanupManagedWorktrees({
        managedRoots: [fixture.managed],
        minAgeHours: 0,
        lockRoot: fixture.locks,
        protectedPathsFile: fixture.protectedFile,
      });
      const scannedEntry = entryFor(scanned, worktree);
      expect(scannedEntry.classification).toBe('skip-active');
      expect(scannedEntry.reasons.join(' ')).toMatch(/Live process executing from worktree/);
      expect(scannedEntry.reasons.join(' ')).toContain(String(child.pid));

      const cleanup = await cleanupManagedWorktrees({
        managedRoots: [fixture.managed],
        minAgeHours: 0,
        lockRoot: fixture.locks,
        protectedPathsFile: fixture.protectedFile,
        backupRoot: fixture.backups,
        dryRun: false,
      });
      expect(entryFor(cleanup, worktree).removed).toBe(false);
      expect(existsSync(worktree)).toBe(true);
    } finally {
      await killChild(child);
    }
  });

  it('fails safe to skip-uncertain when the live-process probe fails', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'probe-fail-wt');
    const liveProcessProbe = () => ({ ok: false, error: 'lsof unavailable' });

    const scanned = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      liveProcessProbe,
    });
    const scannedEntry = entryFor(scanned, worktree);
    expect(scannedEntry.classification).toBe('skip-uncertain');
    expect(scannedEntry.reasons.join(' ')).toMatch(/Live process inspection failed/);
    expect(scannedEntry.reasons.join(' ')).toContain('lsof unavailable');

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
      liveProcessProbe,
    });
    expect(entryFor(cleanup, worktree).classification).toBe('skip-uncertain');
    expect(entryFor(cleanup, worktree).removed).toBe(false);
    expect(existsSync(worktree)).toBe(true);
  });

  it('does not match a sibling path sharing the worktree prefix', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'boundary-wt');
    const report = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      liveProcessProbe: () => ({
        ok: true,
        processes: [
          {
            pid: 424242,
            cwd: fixture.base,
            commandLine: `node ${worktree}2/server.mjs`,
          },
        ],
      }),
    });
    expect(entryFor(report, worktree).classification).toBe('removable-clean');

    const scanned = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      liveProcessProbe: () => ({
        ok: true,
        processes: [
          {
            pid: 424242,
            cwd: fixture.base,
            commandLine: `node ${worktree}2/server.mjs`,
          },
        ],
      }),
    });
    expect(entryFor(scanned, worktree).classification).toBe('removable-clean');
  });
});

describe('persistent protected paths', { timeout: 15_000 }, () => {
  it('protects worktrees persistently without protectedPaths, and removal restores removability', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'persist-protected-wt');
    expect(readPersistentProtectedPaths({ protectedPathsFile: fixture.protectedFile }).file).toBe(
      path.resolve(fixture.protectedFile),
    );
    expect(readPersistentProtectedPaths({ protectedPathsFile: fixture.protectedFile })).toEqual({
      file: path.resolve(fixture.protectedFile),
      exists: false,
      paths: [],
    });

    const added = addPersistentProtectedPaths([worktree], {
      protectedPathsFile: fixture.protectedFile,
    });
    expect(added.exists).toBe(true);
    expect(added.paths.map((entry) => normalizeTmpPath(entry))).toContain(
      normalizeTmpPath(worktree),
    );
    const onDisk = JSON.parse(readFileSync(fixture.protectedFile, 'utf8')) as {
      version: number;
      paths: string[];
    };
    expect(onDisk.version).toBe(1);
    expect(onDisk.paths.map((entry) => normalizeTmpPath(entry))).toContain(
      normalizeTmpPath(worktree),
    );

    const scanned = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(scanned, worktree).classification).toBe('skip-protected');

    const cleanupWhileProtected = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
    });
    expect(entryFor(cleanupWhileProtected, worktree).removed).toBe(false);
    expect(existsSync(worktree)).toBe(true);

    const removed = removePersistentProtectedPaths([worktree], {
      protectedPathsFile: fixture.protectedFile,
    });
    expect(removed.paths).toEqual([]);

    const afterRemove = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    expect(entryFor(afterRemove, worktree).classification).toBe('removable-clean');
  });

  it('throws on a corrupt persistent protected-paths file and never deletes', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'corrupt-protected-wt');
    writeFileSync(fixture.protectedFile, '{not valid json\n', 'utf8');

    expect(() =>
      readPersistentProtectedPaths({ protectedPathsFile: fixture.protectedFile }),
    ).toThrow(/protected/i);
    await expect(
      cleanupManagedWorktrees({
        managedRoots: [fixture.managed],
        minAgeHours: 0,
        lockRoot: fixture.locks,
        protectedPathsFile: fixture.protectedFile,
      }),
    ).rejects.toThrow(/protected/i);
    await expect(
      cleanupManagedWorktrees({
        managedRoots: [fixture.managed],
        minAgeHours: 0,
        lockRoot: fixture.locks,
        protectedPathsFile: fixture.protectedFile,
        backupRoot: fixture.backups,
        dryRun: false,
      }),
    ).rejects.toThrow(/protected/i);
    expect(existsSync(worktree)).toBe(true);
  });
});

describe('verified backup before removal', () => {
  it('preserves unpushed commits, staged and unstaged diffs, and an ignored .glb with verified hashes', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'dirty-wt', 'feature-backup');
    writeFileSync(path.join(worktree, 'feature.txt'), 'feature commit\n', 'utf8');
    git(worktree, ['add', 'feature.txt']);
    git(worktree, ['commit', '-m', 'feature work']);

    writeFileSync(path.join(worktree, 'a.txt'), 'a-staged\n', 'utf8');
    git(worktree, ['add', 'a.txt']);
    writeFileSync(path.join(worktree, 'b.txt'), 'b-unstaged\n', 'utf8');

    const glbBytes = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x00, 0x01, 0x02, 0x03, 0xff]);
    const glbDir = path.join(worktree, 'assets');
    mkdirSync(glbDir, { recursive: true });
    writeFileSync(path.join(glbDir, 'model.glb'), glbBytes);
    mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
    writeFileSync(path.join(worktree, 'node_modules', 'cache.txt'), '12345', 'utf8');

    const scanned = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
    });
    const scannedEntry = entryFor(scanned, worktree);
    expect(scannedEntry.classification).toBe('removable-after-backup');
    expect(scannedEntry.unpushedCommits).toBeGreaterThanOrEqual(1);
    expect(scannedEntry.dirty).toBe(true);
    expect(scannedEntry.nonRegenerableAssets).toContain('assets/model.glb');
    expect(scannedEntry.nonRegenerableBytes).toBe(glbBytes.byteLength);
    expect(scannedEntry.regenerableBytes).toBeGreaterThanOrEqual(5);
    expect(scannedEntry.totalBytes).toBeGreaterThan(scannedEntry.regenerableBytes);

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
    });
    const entry = entryFor(cleanup, worktree);
    expect(entry.classification).toBe('removable-after-backup');
    expect(entry.backupVerified).toBe(true);
    expect(entry.removed).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(entry.backupPath).toBeDefined();

    const backupDir = entry.backupPath ?? '';
    expect(existsSync(path.join(backupDir, 'repo.bundle'))).toBe(true);
    const bundleVerify = git(fixture.main, [
      'bundle',
      'verify',
      path.join(backupDir, 'repo.bundle'),
    ]);
    expect(bundleVerify).toContain('refs/heads/feature-backup');

    const uncommittedPatch = readFileSync(path.join(backupDir, 'uncommitted.patch'), 'utf8');
    expect(uncommittedPatch).toContain('a-staged');
    expect(uncommittedPatch).toContain('b-unstaged');
    expect(existsSync(path.join(backupDir, 'staged.patch'))).toBe(true);
    expect(readFileSync(path.join(backupDir, 'staged.patch'), 'utf8')).toContain('a-staged');

    const preservedGlb = readFileSync(path.join(backupDir, 'preserved', 'assets', 'model.glb'));
    expect(preservedGlb.equals(glbBytes)).toBe(true);

    const manifest = JSON.parse(readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')) as {
      files: Array<{ path: string; sha256: string; bytes: number }>;
    };
    expect(manifest.files.length).toBeGreaterThanOrEqual(3);
    for (const file of manifest.files) {
      const backedUpFile = path.join(backupDir, file.path);
      expect(existsSync(backedUpFile)).toBe(true);
      expect(sha256Hex(backedUpFile)).toBe(file.sha256);
      expect(readFileSync(backedUpFile).byteLength).toBe(file.bytes);
    }
  });

  it('aborts removal when backup verification fails after tampering', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'tamper-wt', 'feature-tamper');
    writeFileSync(path.join(worktree, 'feature.txt'), 'feature commit\n', 'utf8');
    git(worktree, ['add', 'feature.txt']);
    git(worktree, ['commit', '-m', 'feature work']);
    const glbBytes = Buffer.from('original-glb-bytes', 'utf8');
    mkdirSync(path.join(worktree, 'assets'), { recursive: true });
    writeFileSync(path.join(worktree, 'assets', 'model.glb'), glbBytes);

    const cleanup = await cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      dryRun: false,
      onBackupCreated: (info) => {
        const preserved = path.join(info.backupDir, 'preserved', 'assets', 'model.glb');
        writeFileSync(preserved, 'tampered-after-backup', 'utf8');
      },
    });
    const entry = entryFor(cleanup, worktree);
    expect(entry.classification).toBe('skip-backup-failed');
    expect(entry.backupVerified).toBe(false);
    expect(entry.removed).toBe(false);
    expect(entry.backupPath).toBeDefined();
    expect(existsSync(worktree)).toBe(true);
    expect(readFileSync(path.join(worktree, 'assets', 'model.glb')).equals(glbBytes)).toBe(true);
  });
});

describe('never deletes work it has not backed up', { timeout: 30_000 }, () => {
  type Overrides = Partial<Parameters<typeof cleanupManagedWorktrees>[0]>;

  function run(fixture: Fixture, overrides: Overrides = {}) {
    return cleanupManagedWorktrees({
      managedRoots: [fixture.managed],
      minAgeHours: 0,
      lockRoot: fixture.locks,
      protectedPathsFile: fixture.protectedFile,
      backupRoot: fixture.backups,
      checkLiveProcesses: false,
      dryRun: false,
      ...overrides,
    });
  }

  function write(root: string, relative: string, content: string | Buffer): void {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  function readManifest(backupDir: string) {
    return JSON.parse(readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')) as {
      files: Array<{ path: string; sha256: string; kind?: string; mode?: string }>;
      entries: unknown[];
      symlinks: Array<{ path: string; target: string }>;
    };
  }

  /** Asserts the worktree is gone and every file is restorable byte for byte. */
  function expectRestorable(
    entry: ReturnType<typeof entryFor>,
    files: Record<string, string | Buffer>,
  ): string {
    expect(entry.error).toBeUndefined();
    expect(entry.removed).toBe(true);
    expect(entry.backupVerified).toBe(true);
    expect(existsSync(entry.path)).toBe(false);
    const backupDir = entry.backupPath ?? '';
    const manifest = readManifest(backupDir);
    for (const [relative, content] of Object.entries(files)) {
      const copy = path.join(backupDir, 'preserved', relative);
      expect(readFileSync(copy).equals(Buffer.from(content))).toBe(true);
      const listed = manifest.files.find((file) => file.path === `preserved/${relative}`);
      expect(listed?.sha256).toBe(sha256Hex(copy));
    }
    return backupDir;
  }

  it('backs up every untracked file even when status.showUntrackedFiles is no', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'untracked-wt');
    git(fixture.main, ['config', 'status.showUntrackedFiles', 'no']);
    const files = {
      'newmod/work.ts': 'export const work = 1;\n',
      'newmod/deep/raw.dat': Buffer.from([0, 255, 13, 10, 0, 128]),
      'with space/ünï\ncode.txt': 'odd name\n',
      build: 'a file, not a build directory\n',
    };
    for (const [relative, content] of Object.entries(files)) {
      write(worktree, relative, content);
    }
    write(worktree, 'node_modules/pkg/index.js', 'regenerable\n');
    write(worktree, '.cache/blob', 'regenerable\n');
    write(worktree, 'newmod/.turbo/out.log', 'regenerable\n');

    const dry = entryFor(await run(fixture, { dryRun: true }), worktree);
    expect(dry.classification).toBe('removable-after-backup');
    expect(dry.reasons).toContain('untracked-files');
    expect(dry.reasons.join(' ')).toContain('not backed up (regenerable): .cache, newmod/.turbo');
    expect([...dry.untrackedFiles].sort()).toEqual(Object.keys(files).sort());
    expect(existsSync(fixture.backups)).toBe(false);

    const backupDir = expectRestorable(entryFor(await run(fixture), worktree), files);
    const paths = readManifest(backupDir).files.map((file) => file.path);
    expect(paths.filter((file) => /node_modules|\.cache|\.turbo/.test(file))).toEqual([]);
  });

  it('backs up ignored files owner-only and never reports their contents', async () => {
    const fixture = makeFixture();
    write(fixture.main, '.gitignore', '.env.local\nprivate/\nnode_modules/\ndist/\n');
    git(fixture.main, ['commit', '-am', 'ignore rules']);
    git(fixture.main, ['push', 'origin', 'main']);
    const worktree = addWorktree(fixture, 'ignored-wt');
    const files = {
      '.env.local': 'TOKEN=not-a-real-value\n',
      'private/nested/key.txt': 'not-a-real-key\n',
    };
    for (const [relative, content] of Object.entries(files)) {
      write(worktree, relative, content);
    }
    write(worktree, 'private/node_modules/x.js', 'regenerable\n');
    write(worktree, 'dist/out.js', 'regenerable\n');

    const dry = entryFor(await run(fixture, { dryRun: true }), worktree);
    expect(dry.classification).toBe('removable-after-backup');
    expect(dry.dirty).toBe(false);
    expect(dry.reasons).toEqual(['ignored-files']);
    expect([...dry.ignoredFiles].sort()).toEqual(Object.keys(files).sort());

    const report = await run(fixture);
    const backupDir = expectRestorable(entryFor(report, worktree), files);
    const everything = readdirSync(backupDir, { recursive: true, encoding: 'utf8' });
    expect(everything.some((file) => /node_modules|dist/.test(file))).toBe(false);
    for (const relative of ['.', ...everything]) {
      const stat = statSync(path.join(backupDir, relative));
      expect([relative, stat.mode & 0o777]).toEqual([relative, stat.isDirectory() ? 0o700 : 0o600]);
    }
    const reported =
      JSON.stringify(report) + readFileSync(path.join(backupDir, 'manifest.json'), 'utf8');
    expect(reported).not.toContain('not-a-real');
  });

  it('records symlinks without following them', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'symlink-wt');
    const outside = path.join(fixture.base, 'outside');
    write(outside, 'keep.txt', 'outside content\n');
    symlinkSync(path.join(outside, 'keep.txt'), path.join(worktree, 'file-link'));
    symlinkSync(outside, path.join(worktree, 'dir-link'));
    symlinkSync('missing', path.join(worktree, 'broken-link'));

    const backupDir = expectRestorable(entryFor(await run(fixture), worktree), {});
    const manifest = readManifest(backupDir);
    expect([...manifest.symlinks].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'broken-link', target: 'missing' },
      { path: 'dir-link', target: outside },
      { path: 'file-link', target: path.join(outside, 'keep.txt') },
    ]);
    expect(readdirSync(path.join(backupDir, 'preserved'))).toEqual([]);
    expect(readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('outside content\n');
  });

  it.each([
    ['a file dropped from the manifest', 'missing file: work.ts'],
    ['a symlink dropped from the manifest', 'missing symlink: link'],
    ['a file created during the backup', 'missing file: late.ts'],
    ['a file edited during the backup', 'changed during backup: work.ts'],
    ['a tracked file edited during the backup', 'does not match worktree: uncommitted.patch'],
  ])('keeps the worktree when verification finds %s', async (scenario, message) => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'verify-wt');
    write(worktree, 'work.ts', 'original\n');
    symlinkSync('work.ts', path.join(worktree, 'link'));
    const report = await run(fixture, {
      onBackupCreated: (info) => {
        const manifest = readManifest(info.backupDir);
        if (scenario.startsWith('a file dropped')) {
          manifest.files = manifest.files.filter((file) => file.path !== 'preserved/work.ts');
        } else if (scenario.startsWith('a symlink dropped')) {
          manifest.symlinks = [];
        } else if (scenario.startsWith('a file created')) {
          write(worktree, 'late.ts', 'late\n');
        } else if (scenario.startsWith('a file edited')) {
          write(worktree, 'work.ts', 'edited\n');
        } else {
          write(worktree, 'a.txt', 'edited\n');
        }
        writeFileSync(info.manifestPath, JSON.stringify(manifest));
      },
    });
    const entry = entryFor(report, worktree);
    expect(entry.classification).toBe('skip-backup-failed');
    expect(entry.error).toContain(message);
    expect(entry.removed).toBe(false);
    expect(readFileSync(path.join(worktree, 'work.ts'), 'utf8')).toBe(
      scenario.startsWith('a file edited') ? 'edited\n' : 'original\n',
    );
  });

  it('skips locked worktrees, including one locked while its backup runs', async () => {
    const fixture = makeFixture();
    const clean = addWorktree(fixture, 'locked-clean');
    const dirty = addWorktree(fixture, 'locked-dirty');
    const late = addWorktree(fixture, 'locked-late');
    write(dirty, 'work.ts', 'dirty work\n');
    write(late, 'work.ts', 'late work\n');
    git(fixture.main, ['worktree', 'lock', '--reason', 'on a USB drive', clean]);
    git(fixture.main, ['worktree', 'lock', dirty]);

    const dry = await run(fixture, { dryRun: true });
    expect(entryFor(dry, clean).classification).toBe('skip-locked');
    expect(entryFor(dry, clean).reasons.join(' ')).toContain('on a USB drive');
    expect(entryFor(dry, dirty).classification).toBe('skip-locked');
    expect(entryFor(dry, late).classification).toBe('removable-after-backup');

    const report = await run(fixture, {
      onBackupCreated: () => {
        git(fixture.main, ['worktree', 'lock', late]);
      },
    });
    for (const worktree of [clean, dirty, late]) {
      const entry = entryFor(report, worktree);
      expect(entry.classification).toBe('skip-locked');
      expect(entry.reasons.join(' ')).toContain('Worktree is locked');
      expect(entry.removed).toBe(false);
      expect(readFileSync(path.join(worktree, 'a.txt'), 'utf8')).toBe('a-one\n');
    }
    expect(readFileSync(path.join(dirty, 'work.ts'), 'utf8')).toBe('dirty work\n');
    expect(readFileSync(path.join(late, 'work.ts'), 'utf8')).toBe('late work\n');
  });

  it.each([
    ['status', 'git-status-failed'],
    ['ls-files', 'git-ls-files-failed'],
    ['for-each-ref', 'git-for-each-ref-failed'],
    ['merge-base', 'git-merge-base-failed'],
    ['rev-list', 'git-rev-list-failed'],
    ['branch', 'git-branch-failed'],
    ['--git-common-dir', 'git-common-dir-unavailable'],
  ])('treats a failed git %s as uncertain', async (failing, reason) => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'failing-git');
    write(worktree, 'committed.txt', 'unpushed\n');
    git(worktree, ['add', '.']);
    git(worktree, ['commit', '-m', 'unpushed']);
    const gitPath = path.join(fixture.base, 'failing-git.sh');
    writeFileSync(
      gitPath,
      `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = "${failing}" ] && exit 128; done\nexec "${GIT_BIN}" "$@"\n`,
      { mode: 0o755 },
    );
    const entry = entryFor(await run(fixture, { gitPath }), worktree);
    expect(entry.classification).toBe('skip-uncertain');
    expect(entry.reasons).toContain(reason);
    expect(entry.removed).toBe(false);
    expect(readFileSync(path.join(worktree, 'committed.txt'), 'utf8')).toBe('unpushed\n');
  });

  it('bundles unpushed commits from a detached worktree', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'detached-wt');
    write(worktree, 'committed.txt', 'detached work\n');
    git(worktree, ['add', '.']);
    git(worktree, ['commit', '-m', 'detached']);
    const head = git(worktree, ['rev-parse', 'HEAD']).trim();

    const backupDir = expectRestorable(entryFor(await run(fixture), worktree), {});
    const restored = path.join(fixture.base, 'restored');
    git(fixture.base, ['init', restored]);
    git(restored, ['fetch', path.join(backupDir, 'repo.bundle'), 'HEAD']);
    expect(git(restored, ['show', `${head}:committed.txt`])).toBe('detached work\n');
  });

  it('backs up edits hidden by skip-worktree and assume-unchanged', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'hidden-wt');
    git(worktree, ['update-index', '--skip-worktree', 'a.txt']);
    git(worktree, ['update-index', '--assume-unchanged', 'b.txt']);
    write(worktree, 'a.txt', 'hidden a\n');
    write(worktree, 'b.txt', 'hidden b\n');
    const entry = entryFor(await run(fixture), worktree);
    expect(entry.reasons).toEqual(['tracked-files-hidden-from-status']);
    expectRestorable(entry, { 'a.txt': 'hidden a\n', 'b.txt': 'hidden b\n' });
  });

  it('backs up an untracked source file inside a tracked build-named directory', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'tracked-build-src');
    write(worktree, 'src/build/a.ts', 'export const a = 1;\n');
    git(worktree, ['add', '.']);
    git(worktree, ['commit', '-m', 'add tracked build source']);
    write(worktree, 'src/build/new.ts', 'export const n = 2;\n');

    const entry = entryFor(await run(fixture), worktree);
    expect(entry.classification).toBe('removable-after-backup');
    expect(entry.reasons).toContain('untracked-files');
    expect(entry.untrackedFiles).toContain('src/build/new.ts');
    expectRestorable(entry, { 'src/build/new.ts': 'export const n = 2;\n' });
  });

  it('backs up an ignored source file inside a gitignored build dir that has tracked files', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'ignored-build-src');
    write(worktree, '.gitignore', 'build/\n');
    git(worktree, ['add', '.gitignore']);
    write(worktree, 'src/build/a.ts', 'export const a = 1;\n');
    git(worktree, ['add', '-f', 'src/build/a.ts']);
    git(worktree, ['commit', '-m', 'add tracked build source']);
    // new.ts matches the build/ ignore rule, so git reports it as ignored.
    write(worktree, 'src/build/new.ts', 'export const n = 2;\n');

    const entry = entryFor(await run(fixture), worktree);
    expect(entry.classification).toBe('removable-after-backup');
    expect(entry.reasons).toContain('ignored-files');
    expect(entry.ignoredFiles).toContain('src/build/new.ts');
    expectRestorable(entry, { 'src/build/new.ts': 'export const n = 2;\n' });
  });

  it('backs up an embedded repository including its git metadata', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'embedded-wt');
    const embedded = path.join(worktree, 'embedded');
    git(worktree, ['init', embedded]);
    write(embedded, 'inner.txt', 'inner work\n');
    git(embedded, ['add', '.']);
    git(embedded, ['commit', '-m', 'inner']);
    git(embedded, ['checkout', '-b', 'build/inner']);

    const backupDir = expectRestorable(entryFor(await run(fixture), worktree), {
      'embedded/inner.txt': 'inner work\n',
    });
    const copy = path.join(backupDir, 'preserved', 'embedded');
    expect(git(copy, ['show', 'build/inner:inner.txt'])).toBe('inner work\n');
  });

  it('skips worktrees containing a nested worktree or populated submodule', async () => {
    const fixture = makeFixture();
    const outer = addWorktree(fixture, 'outer-wt');
    const nested = path.join(outer, 'nested');
    git(fixture.main, ['worktree', 'add', '--detach', nested, 'HEAD']);
    write(nested, 'work.ts', 'nested work\n');
    const parent = addWorktree(fixture, 'submodule-wt');
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', fixture.remote, 'sub']);
    write(parent, 'sub/work.ts', 'submodule work\n');

    const report = await run(fixture);
    expect(entryFor(report, outer).classification).toBe('skip-uncertain');
    expect(entryFor(report, outer).reasons).toContain('nested-git-worktree');
    expect(entryFor(report, parent).classification).toBe('skip-uncertain');
    expect(entryFor(report, parent).reasons).toContain('populated-submodule');
    expect(readFileSync(path.join(nested, 'work.ts'), 'utf8')).toBe('nested work\n');
    expect(readFileSync(path.join(parent, 'sub/work.ts'), 'utf8')).toBe('submodule work\n');
  });

  it('keeps a clean worktree that gained work after it was inspected', async () => {
    const fixture = makeFixture();
    const first = addWorktree(fixture, 'a-dirty');
    const second = addWorktree(fixture, 'b-clean');
    write(first, 'work.ts', 'first\n');
    const report = await run(fixture, {
      onBackupCreated: () => write(second, 'late.ts', 'late work\n'),
    });
    expect(entryFor(report, first).removed).toBe(true);
    expect(entryFor(report, second).classification).toBe('skip-uncertain');
    expect(readFileSync(path.join(second, 'late.ts'), 'utf8')).toBe('late work\n');
  });

  it('backs up untracked, non-ignored source under build and output directory names', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'build-source-wt');
    const files = {
      'scripts/build/release.mjs': 'export const release = 1;\n',
      'dist/notes.md': 'hand written\n',
      'pkg/target/plan.rs': 'fn main() {}\n',
      'coverage/README.md': 'why\n',
    };
    for (const [relative, content] of Object.entries(files)) {
      write(worktree, relative, content);
    }
    // An embedded repository is reported as one directory and expanded.
    const embedded = path.join(worktree, 'vendor');
    git(worktree, ['init', embedded]);
    write(worktree, 'vendor/build/tool.sh', 'echo tool\n');
    const nested = { 'vendor/build/tool.sh': 'echo tool\n' };

    expectRestorable(entryFor(await run(fixture), worktree), { ...files, ...nested });
  });

  it.each([
    ['a new file', 'late.ts'],
    ['an edit to a backed-up file', 'work.ts'],
    ['an edit to a tracked file', 'a.txt'],
    ['a new ignored file', 'late.bin'],
  ])('keeps a worktree that gained %s after its backup was verified', async (_label, late) => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'late-write-wt');
    write(worktree, 'work.ts', 'work\n');

    const report = await run(fixture, {
      verifyBackup: () => {
        write(worktree, late, 'late work\n');
        return true;
      },
    });

    const entry = entryFor(report, worktree);
    expect(entry.classification).toBe('skip-uncertain');
    expect(entry.removed).toBe(false);
    expect(entry.backupVerified).toBe(true);
    expect(readFileSync(path.join(worktree, late), 'utf8')).toBe('late work\n');
  });

  it('refuses a backup root inside the worktree being removed', async () => {
    const fixture = makeFixture();
    const worktree = addWorktree(fixture, 'self-backup');
    write(worktree, 'work.ts', 'work\n');
    const report = await run(fixture, { backupRoot: path.join(worktree, 'backups') });
    expect(entryFor(report, worktree).classification).toBe('skip-backup-failed');
    expect(readFileSync(path.join(worktree, 'work.ts'), 'utf8')).toBe('work\n');
  });
});

function targetLine(worktreePath: string): string {
  return `worktree ${worktreePath}`;
}
