import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sync-parallel.mjs');
const tempRoots = [];

function makeTempRoot(prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  return env;
}

after(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function runScript(args, cwd, extraEnv = {}) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...cleanEnv(), ...extraEnv },
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runScriptOk(args, cwd, extraEnv = {}) {
  const result = runScript(args, cwd, extraEnv);
  assert.equal(result.code, 0, `expected success for ${args.join(' ')}\n${result.stderr}`);
  return result;
}

function runScriptJson(args, cwd, extraEnv = {}) {
  const result = runScriptOk([...args, '--json'], cwd, extraEnv);
  return JSON.parse(result.stdout);
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv() });
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed in ${cwd}\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout.trim();
}

function spawnScript(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      env: cleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('sync-parallel CLI', () => {
  test('is executable with a node shebang', () => {
    const content = readFileSync(scriptPath, 'utf8');
    assert.ok(content.startsWith('#!/usr/bin/env node\n'));
    const mode = statSync(scriptPath).mode;
    assert.notEqual(mode & 0o111, 0, 'sync-parallel.mjs must be executable');

    const dir = makeTempRoot('sync-parallel-exec-');
    const direct = spawnSync(scriptPath, ['status', '--sync-dir', dir], {
      cwd: dir,
      encoding: 'utf8',
      env: cleanEnv(),
    });
    assert.equal(direct.status, 0, direct.stderr);
    assert.match(direct.stdout, /Active claims \(0\)/);
  });

  test('--help exits 0 and validation failures exit non-zero', () => {
    const dir = makeTempRoot('sync-parallel-help-');
    const help = runScript(['--help'], dir);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /claim/);
    assert.match(help.stdout, /publish/);
    assert.match(help.stdout, /poll/);
    assert.match(help.stdout, /status/);
    assert.match(help.stdout, /release/);
    assert.match(help.stdout, /--repo <path>/);
    assert.ok((help.stdout.match(/--repo <path>/g) ?? []).length >= 5);

    const cases = [
      [],
      ['nope'],
      ['claim', '--lane', 'lane-a'],
      ['claim', '--paths', 'src/a.ts'],
      ['claim', '--lane', 'lane-a', '--paths', 'src/a.ts', '--bogus-flag'],
      ['claim', '--lane', 'lane-a', '--paths', 'src/a.ts', '--ttl-ms', '0'],
      ['claim', '--lane', 'lane-a', '--paths', 'src/a.ts', '--ttl-ms', 'abc'],
      ['claim', '--lane', 'lane-a', '--paths', ''],
      ['claim', '--lane'],
      ['claim', '--lane', 'lane-a', '--lane', 'lane-b', '--paths', 'src/a.ts'],
      ['publish', '--lane', 'lane-a', '--kind', 'bogus', '--summary', 'x'],
      ['publish', '--lane', 'lane-a', '--kind', 'note'],
      ['poll'],
      ['poll', '--lane', 'lane-a', '--since', '-1'],
      ['poll', '--lane', 'lane-a', '--since', '1.5'],
      ['status', '--lane', 'lane-a'],
      ['release'],
      ['status', 'positional'],
    ];
    for (const args of cases) {
      const result = runScript([...args, '--sync-dir', dir], dir);
      assert.notEqual(result.code, 0, `expected failure for: ${args.join(' ')}`);
    }

    const unknown = runScript(['claim', '--lane', 'lane-a', '--paths', 'a.ts', '--bogus'], dir);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown option/);

    const badLane = runScript(
      ['claim', '--lane', '../evil', '--paths', 'a.ts', '--sync-dir', dir],
      dir,
    );
    assert.notEqual(badLane.code, 0);
    assert.match(badLane.stderr, /unsafe lane ID/);
    assert.equal(existsSync(path.join(path.dirname(dir), 'evil.json')), false);

    const traversal = runScript(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'note',
        '--summary',
        'x',
        '--paths',
        '../evil.ts',
        '--sync-dir',
        dir,
      ],
      dir,
    );
    assert.notEqual(traversal.code, 0);
    assert.match(traversal.stderr, /traversal|repo-relative/);
  });

  test('claim, publish, poll, status, and release work with explicit --sync-dir', () => {
    const cwd = makeTempRoot('sync-parallel-flow-');
    const syncDir = path.join(cwd, 'ledger');

    const claimA = runScriptJson(
      [
        'claim',
        '--lane',
        'lane-a',
        '--paths',
        'src/shared.ts,src/a.ts',
        '--branch',
        'feature/a',
        '--ttl-ms',
        '60000',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(claimA.claim.lane, 'lane-a');
    assert.deepEqual(claimA.claim.paths, ['src/shared.ts', 'src/a.ts']);
    assert.equal(claimA.claim.branch, 'feature/a');
    assert.ok(typeof claimA.claim.host === 'string' && claimA.claim.host !== '');
    assert.deepEqual(claimA.overlaps, []);

    const claimB = runScriptJson(
      ['claim', '--lane', 'lane-b', '--paths', 'src/shared.ts', '--sync-dir', syncDir],
      cwd,
    );
    assert.deepEqual(claimB.overlaps, [
      { other_lane: 'lane-a', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);

    const humanClaim = runScript(
      ['claim', '--lane', 'lane-c', '--paths', 'src/c.ts', '--sync-dir', syncDir],
      cwd,
    );
    assert.equal(humanClaim.code, 0, humanClaim.stderr);
    assert.match(humanClaim.stdout, /Claimed lane "lane-c"/);
    assert.match(humanClaim.stdout, /Overlaps: none/);

    const first = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'contract',
        '--summary',
        'API changed',
        '--paths',
        'src/shared.ts',
        '--symbols',
        'renderA,renderB',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(first.seq, 1);
    assert.equal(first.kind, 'contract');
    assert.deepEqual(first.symbols, ['renderA', 'renderB']);

    const second = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-b',
        '--kind',
        'note',
        '--summary',
        'heads up',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(second.seq, 2);

    const peek = runScriptJson(
      ['poll', '--lane', 'lane-a', '--no-advance', '--sync-dir', syncDir],
      cwd,
    );
    assert.equal(peek.lane, 'lane-a');
    assert.deepEqual(
      peek.events.map((event) => event.summary),
      ['heads up'],
    );
    assert.equal(peek.cursor, 0);
    assert.deepEqual(
      peek.active_lanes.map((claim) => claim.lane),
      ['lane-a', 'lane-b', 'lane-c'],
    );
    assert.deepEqual(peek.overlaps, [
      { other_lane: 'lane-b', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);

    const polled = runScriptJson(['poll', '--lane', 'lane-a', '--sync-dir', syncDir], cwd);
    assert.equal(polled.cursor, 2);
    const repoll = runScriptJson(['poll', '--lane', 'lane-a', '--sync-dir', syncDir], cwd);
    assert.deepEqual(repoll.events, []);

    const sincePoll = runScriptJson(
      ['poll', '--lane', 'lane-c', '--since', '1', '--no-advance', '--sync-dir', syncDir],
      cwd,
    );
    assert.deepEqual(
      sincePoll.events.map((event) => event.seq),
      [2],
    );

    const status = runScriptJson(['status', '--sync-dir', syncDir], cwd);
    assert.deepEqual(
      status.active_claims.map((claim) => claim.lane),
      ['lane-a', 'lane-b', 'lane-c'],
    );
    assert.equal(status.stale_count, 0);
    assert.deepEqual(status.overlaps, [
      {
        lane: 'lane-a',
        other_lane: 'lane-b',
        my_path: 'src/shared.ts',
        other_path: 'src/shared.ts',
      },
    ]);
    assert.deepEqual(
      status.broadcasts.map((broadcast) => broadcast.seq),
      [1, 2],
    );

    const humanStatus = runScript(['status', '--sync-dir', syncDir], cwd);
    assert.match(humanStatus.stdout, /Active claims \(3\)/);
    assert.match(humanStatus.stdout, /Stale claims: 0/);
    assert.match(humanStatus.stdout, /lane-a <-> lane-b/);

    const humanPoll = runScript(['poll', '--lane', 'lane-b', '--sync-dir', syncDir], cwd);
    assert.match(humanPoll.stdout, /API changed/);

    const released = runScriptJson(['release', '--lane', 'lane-a', '--sync-dir', syncDir], cwd);
    assert.deepEqual(released, { lane: 'lane-a', released: true });
    const releasedAgain = runScriptJson(
      ['release', '--lane', 'lane-a', '--sync-dir', syncDir],
      cwd,
    );
    assert.deepEqual(releasedAgain, { lane: 'lane-a', released: false });

    const afterRelease = runScriptJson(['status', '--sync-dir', syncDir], cwd);
    assert.deepEqual(
      afterRelease.active_claims.map((claim) => claim.lane),
      ['lane-b', 'lane-c'],
    );
  });

  test('two real worktrees share one automatic ledger under the git common dir', {
    timeout: 60000,
  }, () => {
    const root = makeTempRoot('sync-parallel-worktrees-');
    const mainRepo = path.join(root, 'main');
    mkdirSync(mainRepo, { recursive: true });
    runGit(mainRepo, ['init', '-b', 'main']);
    runGit(mainRepo, ['config', 'user.email', 'test@example.com']);
    runGit(mainRepo, ['config', 'user.name', 'Sync Test']);
    runGit(mainRepo, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(mainRepo, 'README.md'), '# fixture\n', 'utf8');
    runGit(mainRepo, ['add', 'README.md']);
    runGit(mainRepo, ['commit', '-m', 'initial']);

    const worktreeA = path.join(root, 'work-a');
    const worktreeB = path.join(root, 'work-b');
    runGit(mainRepo, ['worktree', 'add', '-b', 'lane-a-branch', worktreeA, 'HEAD']);
    runGit(mainRepo, ['worktree', 'add', '-b', 'lane-b-branch', worktreeB, 'HEAD']);

    const commonFromA = runGit(worktreeA, ['rev-parse', '--git-common-dir']);
    const commonFromB = runGit(worktreeB, ['rev-parse', '--git-common-dir']);
    const ledgerFromA = path.join(
      path.isAbsolute(commonFromA) ? commonFromA : path.resolve(worktreeA, commonFromA),
      'intentmeans-live-sync',
    );
    const ledgerFromB = path.join(
      path.isAbsolute(commonFromB) ? commonFromB : path.resolve(worktreeB, commonFromB),
      'intentmeans-live-sync',
    );
    assert.equal(ledgerFromA, ledgerFromB);
    assert.equal(ledgerFromA, path.join(realpathSync(mainRepo), '.git', 'intentmeans-live-sync'));

    // No --sync-dir anywhere below: discovery must come from each worktree cwd.
    const claimA = runScriptJson(
      [
        'claim',
        '--lane',
        'lane-a',
        '--paths',
        'src/shared.ts,src/a.ts',
        '--branch',
        'lane-a-branch',
      ],
      worktreeA,
    );
    assert.equal(claimA.claim.branch, 'lane-a-branch');
    assert.deepEqual(claimA.overlaps, []);
    assert.ok(existsSync(path.join(ledgerFromA, 'claims', 'lane-a.json')));

    const claimB = runScriptJson(
      ['claim', '--lane', 'lane-b', '--paths', 'src/shared.ts', '--branch', 'lane-b-branch'],
      worktreeB,
    );
    assert.deepEqual(claimB.overlaps, [
      { other_lane: 'lane-a', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);

    const publishedB = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-b',
        '--kind',
        'interface',
        '--summary',
        'shared interface changed',
        '--paths',
        'src/shared.ts',
        '--symbols',
        'SharedThing',
      ],
      worktreeB,
    );
    assert.equal(publishedB.seq, 1);

    const polledA = runScriptJson(['poll', '--lane', 'lane-a'], worktreeA);
    assert.deepEqual(
      polledA.events.map((event) => event.summary),
      ['shared interface changed'],
    );
    assert.equal(polledA.cursor, 1);
    assert.deepEqual(polledA.overlaps, [
      { other_lane: 'lane-b', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);
    assert.deepEqual(
      polledA.active_lanes.map((claim) => claim.lane),
      ['lane-a', 'lane-b'],
    );

    const publishedA = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'hotspot',
        '--summary',
        'hot file edited',
        '--paths',
        'src/a.ts',
      ],
      worktreeA,
    );
    assert.equal(publishedA.seq, 2);

    const polledB = runScriptJson(['poll', '--lane', 'lane-b'], worktreeB);
    assert.deepEqual(
      polledB.events.map((event) => event.summary),
      ['hot file edited'],
    );
    assert.equal(polledB.cursor, 2);

    const statusFromB = runScriptJson(['status'], worktreeB);
    assert.deepEqual(
      statusFromB.active_claims.map((claim) => claim.lane),
      ['lane-a', 'lane-b'],
    );
    assert.deepEqual(
      statusFromB.broadcasts.map((broadcast) => broadcast.seq),
      [1, 2],
    );

    const humanStatus = runScript(['status'], worktreeA);
    assert.equal(humanStatus.code, 0, humanStatus.stderr);
    assert.match(humanStatus.stdout, /Active claims \(2\)/);
    assert.match(humanStatus.stdout, /lane-b/);

    const released = runScriptJson(['release', '--lane', 'lane-a'], worktreeA);
    assert.deepEqual(released, { lane: 'lane-a', released: true });
    const statusAfterRelease = runScriptJson(['status'], worktreeB);
    assert.deepEqual(
      statusAfterRelease.active_claims.map((claim) => claim.lane),
      ['lane-b'],
    );
  });

  test('--repo targets another repository for claim, publish, poll, status, and release', {
    timeout: 60000,
  }, () => {
    const root = makeTempRoot('sync-parallel-repo-');
    const targetRepo = path.join(root, 'target');
    const otherRepo = path.join(root, 'other');
    for (const repo of [targetRepo, otherRepo]) {
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      runGit(repo, ['config', 'user.email', 'test@example.com']);
      runGit(repo, ['config', 'user.name', 'Sync Test']);
      runGit(repo, ['config', 'commit.gpgsign', 'false']);
      writeFileSync(path.join(repo, 'README.md'), '# fixture\n', 'utf8');
      runGit(repo, ['add', 'README.md']);
      runGit(repo, ['commit', '-m', 'initial']);
    }
    const targetLedger = path.join(realpathSync(targetRepo), '.git', 'intentmeans-live-sync');
    const otherLedger = path.join(realpathSync(otherRepo), '.git', 'intentmeans-live-sync');

    // Every command below runs with cwd in otherRepo and no --sync-dir: the
    // ledger must come from --repo (targetRepo), never from the cwd repo.
    const claimA = runScriptJson(
      ['claim', '--lane', 'lane-a', '--paths', 'src/shared.ts,src/a.ts', '--repo', targetRepo],
      otherRepo,
    );
    assert.equal(claimA.claim.lane, 'lane-a');
    assert.deepEqual(claimA.overlaps, []);
    assert.ok(existsSync(path.join(targetLedger, 'claims', 'lane-a.json')));
    assert.equal(existsSync(path.join(otherLedger, 'claims', 'lane-a.json')), false);

    // A relative --repo resolves against the cwd (otherRepo -> ../target).
    const claimB = runScriptJson(
      ['claim', '--lane', 'lane-b', '--paths', 'src/shared.ts', '--repo', '../target'],
      otherRepo,
    );
    assert.deepEqual(claimB.overlaps, [
      { other_lane: 'lane-a', my_path: 'src/shared.ts', other_path: 'src/shared.ts' },
    ]);

    const published = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'contract',
        '--summary',
        'API changed',
        '--paths',
        'src/shared.ts',
        '--symbols',
        'renderA',
        '--repo=../target',
      ],
      otherRepo,
    );
    assert.equal(published.seq, 1);
    assert.equal(published.deduplicated, undefined);

    const duplicate = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'contract',
        '--summary',
        'API changed',
        '--paths',
        './src/shared.ts',
        '--symbols',
        ' renderA ',
        '--repo',
        targetRepo,
      ],
      otherRepo,
    );
    assert.equal(duplicate.seq, 1);
    assert.equal(duplicate.id, published.id);
    assert.equal(duplicate.deduplicated, true);

    const polled = runScriptJson(['poll', '--lane', 'lane-b', '--repo', '../target'], otherRepo);
    assert.deepEqual(
      polled.events.map((event) => event.summary),
      ['API changed'],
    );
    assert.equal(polled.cursor, 1);
    assert.deepEqual(
      polled.active_lanes.map((claim) => claim.lane),
      ['lane-a', 'lane-b'],
    );

    const status = runScriptJson(['status', '--repo', targetRepo], otherRepo);
    assert.deepEqual(
      status.active_claims.map((claim) => claim.lane),
      ['lane-a', 'lane-b'],
    );
    assert.deepEqual(
      status.broadcasts.map((broadcast) => broadcast.seq),
      [1],
    );

    // Without --repo, the cwd repository (other) has its own empty ledger.
    const otherStatus = runScriptJson(['status'], otherRepo);
    assert.deepEqual(otherStatus.active_claims, []);
    assert.deepEqual(otherStatus.broadcasts, []);

    const released = runScriptJson(
      ['release', '--lane', 'lane-a', '--repo', '../target'],
      otherRepo,
    );
    assert.deepEqual(released, { lane: 'lane-a', released: true });
    assert.equal(existsSync(path.join(targetLedger, 'claims', 'lane-a.json')), false);

    // --repo may also precede the command, as in integrate-parallel.mjs.
    const statusAfterRelease = runScriptJson(['--repo', targetRepo, 'status'], otherRepo);
    assert.deepEqual(
      statusAfterRelease.active_claims.map((claim) => claim.lane),
      ['lane-b'],
    );
  });

  test('publish deduplicates consecutive retries and publishes nonduplicates with new sequences', () => {
    const cwd = makeTempRoot('sync-parallel-dedup-');
    const syncDir = path.join(cwd, 'ledger');
    const publishJson = (args) =>
      runScriptJson(
        [
          'publish',
          '--lane',
          'lane-a',
          '--kind',
          'contract',
          '--summary',
          'API changed',
          '--paths',
          'src/a.ts,src/b.ts',
          '--symbols',
          'Foo,Bar',
          ...args,
        ],
        cwd,
      );

    const first = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'contract',
        '--summary',
        'API changed',
        '--paths',
        './src/a.ts,src//a.ts/,src/b.ts',
        '--symbols',
        ' Foo ,Foo,Bar',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(first.seq, 1);
    assert.equal(first.deduplicated, undefined);
    assert.deepEqual(first.paths, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(first.symbols, ['Foo', 'Bar']);

    // Same lane/kind/summary and paths/symbols that only differ before
    // normalization is a retry of seq 1, not a new broadcast.
    const retry = publishJson(['--sync-dir', syncDir]);
    assert.equal(retry.seq, 1);
    assert.equal(retry.id, first.id);
    assert.equal(retry.deduplicated, true);
    const retryAgain = publishJson(['--sync-dir', syncDir]);
    assert.equal(retryAgain.seq, 1);
    assert.equal(retryAgain.deduplicated, true);

    const humanRetry = runScript(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'contract',
        '--summary',
        'API changed',
        '--paths',
        'src/a.ts,src/b.ts',
        '--symbols',
        'Foo,Bar',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(humanRetry.code, 0, humanRetry.stderr);
    assert.match(humanRetry.stdout, /Published #1 /);
    assert.match(humanRetry.stdout, /deduplicated/);

    const statusAfterRetries = runScriptJson(['status', '--sync-dir', syncDir], cwd);
    assert.deepEqual(
      statusAfterRetries.broadcasts.map((broadcast) => broadcast.seq),
      [1],
    );

    // Differing in any one field, or from another lane, publishes anew.
    // First: a different summary (seq 2).
    const diffSummary = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'contract',
        '--summary',
        'API changed v2',
        '--paths',
        'src/a.ts,src/b.ts',
        '--symbols',
        'Foo,Bar',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(diffSummary.seq, 2);
    assert.equal(diffSummary.deduplicated, undefined);
    // Then: a different kind (seq 3), different paths (seq 4), and
    // different symbols (seq 5), each relative to the previous broadcast.
    assert.equal(
      runScriptJson(
        [
          'publish',
          '--lane',
          'lane-a',
          '--kind',
          'interface',
          '--summary',
          'API changed v2',
          '--paths',
          'src/a.ts,src/b.ts',
          '--symbols',
          'Foo,Bar',
          '--sync-dir',
          syncDir,
        ],
        cwd,
      ).seq,
      3,
    );
    assert.equal(
      runScriptJson(
        [
          'publish',
          '--lane',
          'lane-a',
          '--kind',
          'interface',
          '--summary',
          'API changed v2',
          '--paths',
          'src/c.ts',
          '--symbols',
          'Foo,Bar',
          '--sync-dir',
          syncDir,
        ],
        cwd,
      ).seq,
      4,
    );
    assert.equal(
      runScriptJson(
        [
          'publish',
          '--lane',
          'lane-a',
          '--kind',
          'interface',
          '--summary',
          'API changed v2',
          '--paths',
          'src/c.ts',
          '--symbols',
          'Other',
          '--sync-dir',
          syncDir,
        ],
        cwd,
      ).seq,
      5,
    );
    const otherLane = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-b',
        '--kind',
        'interface',
        '--summary',
        'API changed v2',
        '--paths',
        'src/c.ts',
        '--symbols',
        'Other',
        '--sync-dir',
        syncDir,
      ],
      cwd,
    );
    assert.equal(otherLane.seq, 6);
    assert.equal(otherLane.deduplicated, undefined);

    // A later, different lane-a broadcast supersedes the original as
    // lane-a latest, so repeating the original content publishes anew.
    assert.equal(
      runScriptJson(
        [
          'publish',
          '--lane',
          'lane-a',
          '--kind',
          'note',
          '--summary',
          'later',
          '--sync-dir',
          syncDir,
        ],
        cwd,
      ).seq,
      7,
    );
    const repeatOriginal = publishJson(['--sync-dir', syncDir]);
    assert.equal(repeatOriginal.seq, 8);
    assert.equal(repeatOriginal.deduplicated, undefined);
    assert.notEqual(repeatOriginal.id, first.id);

    const finalStatus = runScriptJson(['status', '--sync-dir', syncDir], cwd);
    assert.deepEqual(
      finalStatus.broadcasts.map((broadcast) => broadcast.seq),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
  });

  test('simultaneous processes receive unique monotonic sequence numbers', {
    timeout: 60000,
  }, async () => {
    const cwd = makeTempRoot('sync-parallel-concurrent-');
    const syncDir = path.join(cwd, 'ledger');
    const count = 12;
    const runs = await Promise.all(
      Array.from({ length: count }, (_value, index) =>
        spawnScript(
          [
            'publish',
            '--lane',
            `lane-${index}`,
            '--kind',
            'note',
            '--summary',
            `msg-${index}`,
            '--sync-dir',
            syncDir,
            '--json',
          ],
          cwd,
        ),
      ),
    );

    for (const run of runs) {
      assert.equal(run.code, 0, run.stderr);
    }
    const seqs = runs.map((run) => JSON.parse(run.stdout).seq).sort((a, b) => a - b);
    assert.deepEqual(
      seqs,
      Array.from({ length: count }, (_value, index) => index + 1),
    );

    const status = runScriptJson(['status', '--sync-dir', syncDir], cwd);
    assert.deepEqual(
      status.broadcasts.map((broadcast) => broadcast.seq),
      Array.from({ length: count }, (_value, index) => index + 1),
    );
    assert.equal(new Set(status.broadcasts.map((broadcast) => broadcast.summary)).size, count);
  });

  test('--repo --json is a usage error with exit 2', () => {
    const dir = makeTempRoot('sync-parallel-repo-flag-');
    const cases = [
      ['status', '--repo', '--json'],
      ['--repo', '--json', 'status'],
      ['status', '--repo=--json'],
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'note',
        '--summary',
        'flag-like repo',
        '--repo',
        '--json',
      ],
    ];
    for (const args of cases) {
      const result = runScript(args, dir);
      assert.equal(result.code, 2, `expected exit 2 for: ${args.join(' ')}`);
      assert.match(result.stderr, /Missing value for --repo/);
    }
  });

  test('inherited GIT_DIR does not redirect --repo publish/status to another repository', {
    timeout: 60000,
  }, () => {
    const root = makeTempRoot('sync-parallel-repo-git-dir-');
    const repoA = path.join(root, 'repo-a');
    const repoB = path.join(root, 'repo-b');
    for (const repo of [repoA, repoB]) {
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      runGit(repo, ['config', 'user.email', 'test@example.com']);
      runGit(repo, ['config', 'user.name', 'Sync Test']);
      runGit(repo, ['config', 'commit.gpgsign', 'false']);
      writeFileSync(path.join(repo, 'README.md'), '# fixture\n', 'utf8');
      runGit(repo, ['add', 'README.md']);
      runGit(repo, ['commit', '-m', 'initial']);
    }
    const ledgerA = path.join(realpathSync(repoA), '.git', 'intentmeans-live-sync');
    const ledgerB = path.join(realpathSync(repoB), '.git', 'intentmeans-live-sync');
    const injectedEnv = { GIT_DIR: path.join(realpathSync(repoB), '.git') };

    const published = runScriptJson(
      [
        'publish',
        '--lane',
        'lane-a',
        '--kind',
        'note',
        '--summary',
        'broadcast for repo A only',
        '--repo',
        repoA,
      ],
      repoB,
      injectedEnv,
    );
    assert.equal(published.seq, 1);
    assert.equal(published.summary, 'broadcast for repo A only');

    const statusA = runScriptJson(['status', '--repo', repoA], repoB, injectedEnv);
    assert.deepEqual(
      statusA.broadcasts.map((broadcast) => broadcast.summary),
      ['broadcast for repo A only'],
    );
    assert.match(
      readFileSync(path.join(ledgerA, 'events.ndjson'), 'utf8'),
      /broadcast for repo A only/,
    );
    assert.equal(existsSync(path.join(ledgerB, 'events.ndjson')), false);

    const statusB = runScriptJson(['status', '--repo', repoB], repoB);
    assert.deepEqual(statusB.broadcasts, []);
  });
});
