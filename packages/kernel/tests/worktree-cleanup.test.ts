import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Worktree Cleanup Test',
      GIT_AUTHOR_EMAIL: 'worktree-cleanup@example.invalid',
      GIT_COMMITTER_NAME: 'Worktree Cleanup Test',
      GIT_COMMITTER_EMAIL: 'worktree-cleanup@example.invalid',
    },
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
  git(base, ['init', '--bare', remote]);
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
    expect(entryFor(withoutPreserve, worktree).classification).toBe('removable-clean');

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
    const bundleVerify = execFileSync(
      GIT_BIN,
      ['-C', fixture.main, 'bundle', 'verify', path.join(backupDir, 'repo.bundle')],
      { encoding: 'utf8' },
    );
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

function targetLine(worktreePath: string): string {
  return `worktree ${worktreePath}`;
}
