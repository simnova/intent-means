import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planTask } from './lan-plan-task.mjs';
import { findPriorWork, namedFiles, similarTitles } from './lan-prior-work.mjs';
import { buildScoutPrompt, buildWorkerPrompt, shouldScoutReplenish } from './lan-team.mjs';
import { isQuickExit, LaunchBackoff, taskRetryAtMs } from './lan-team-backoff.mjs';

const MINUTE = 60_000;

describe('work that is already done', () => {
  // The case of OpenClinXR PR 857: main had the fix, under an unrelated title.
  const title = 'Reject mismatched authored scenario IDs';
  const file = 'packages/runtime/src/scenario-catalog.ts';
  const answers =
    (pulls, log = '') =>
    (command, args) => {
      if (command === 'gh') return JSON.stringify(pulls);
      if (args[0] === 'ls-tree') return `README.md\n${file}`;
      return args[0] === 'log' ? log : '';
    };
  const find = (pulls, log) =>
    findPriorWork({
      repoRoot: '/r',
      title,
      description: 'A lookup in src/scenario-catalog.ts returns another case.',
      exec: answers(pulls, log),
    });

  it('finds commits and PRs that changed the files a task names', () => {
    const merged = {
      number: 916,
      state: 'MERGED',
      title: 'Broken records',
      files: [{ path: file }],
    };
    const other = { number: 1, state: 'OPEN', title: 'Docs', files: [{ path: 'README.md' }] };
    const found = find([merged, other], '60aefbe90 Broken records');
    assert.deepEqual(found.files, [file]);
    assert.deepEqual(found.commits, ['60aefbe90 Broken records']);
    assert.deepEqual(found.pullRequests, [merged]);
  });

  it('finds a PR with a similar title', () => {
    assert.ok(similarTitles(title, 'fix(runtime): reject mismatched scenario IDs at lookup'));
    assert.ok(!similarTitles(title, 'Reject empty exam IDs'));
  });

  it('matches whole file names only', () => {
    assert.deepEqual(namedFiles('see my-app.ts, e.g. here.', ['src/app.ts', 'src/my-app.ts']), [
      'src/my-app.ts',
    ]);
  });

  const args = ['--repo', '/r', '--', '--project', 'p', '--title', title, '--description', 'Do it'];
  const plan = (argv, prior) => {
    const created = [];
    const errors = [];
    const code = planTask(argv, {
      find: () => {
        if (prior instanceof Error) throw prior;
        return prior;
      },
      create: (task) => {
        created.push(task);
        return 0;
      },
      err: (text) => errors.push(text),
    });
    return { code, created, errors: errors.join('\n') };
  };
  const done = { commits: ['abc Same thing'], pullRequests: [] };

  it('creates a new task unchanged', () => {
    const result = plan(args, { commits: [], pullRequests: [] });
    assert.deepEqual(result.created, [args.slice(3)]);
  });

  it('creates nothing when the work may exist, until told what is missing', () => {
    const refused = plan(args, done);
    assert.equal(refused.code, 3);
    assert.deepEqual(refused.created, []);
    assert.match(refused.errors, /on main: abc Same thing/);
    const told = plan(['--new-because', 'line 9 still fails', ...args], done);
    assert.match(told.created[0].at(-1), /^Do it\n\nChecked against earlier work: line 9/);
  });

  it('creates nothing when it cannot check', () => {
    const result = plan(args, new Error('gh: not signed in'));
    assert.equal(result.code, 1);
    assert.deepEqual(result.created, []);
  });

  it('sends the planner through the check', () => {
    const prompt = buildScoutPrompt({
      project: 'p',
      configPath: '/c',
      clientScriptPath: '/lan-client.mjs',
      planScriptPath: '/lan-plan-task.mjs',
      repoRoot: '/r',
      mergedPrs: 'merged one',
    });
    assert.ok(prompt.includes('node /lan-plan-task.mjs --repo /r -- --config /c --project p'));
    assert.ok(!prompt.includes('task-create'));
    assert.ok(prompt.includes('merged one'));
  });
});

describe('backing off', () => {
  it('doubles the pause per failure and lets one worker try first', () => {
    const backoff = new LaunchBackoff();
    assert.equal(backoff.limit(3, 0), 3);
    assert.equal(backoff.failed({ startedAtMs: 0, nowMs: 5 }), MINUTE);
    // Started together with the one above, so it is the same failure.
    assert.equal(backoff.failed({ startedAtMs: 1, nowMs: 6 }), 0);
    assert.equal(backoff.limit(3, MINUTE), 0);
    assert.equal(backoff.limit(3, MINUTE + 5), 1);
    assert.equal(backoff.failed({ startedAtMs: MINUTE + 5, nowMs: MINUTE + 9 }), 2 * MINUTE);
    for (let at = 1; at < 9; at += 1) backoff.failed({ startedAtMs: at * 1e9, nowMs: at * 1e9 });
    assert.equal(backoff.failed({ startedAtMs: 1e10, nowMs: 1e10 }), 30 * MINUTE);
    backoff.worked();
    assert.equal(backoff.limit(3, 1e10), 3);
  });

  it('counts only an early exit with an error as a quick failure', () => {
    assert.ok(isQuickExit({ exitCode: 1, startedAtMs: 0, nowMs: 7000 }));
    assert.ok(!isQuickExit({ exitCode: 0, startedAtMs: 0, nowMs: 7000 }));
    assert.ok(!isQuickExit({ exitCode: 143, startedAtMs: 0, nowMs: 60 * MINUTE }));
  });

  const at = '2027-01-01T00:00:00.000Z';
  const note = { createdAt: at, approach: 'Released without finishing', result: 'push refused' };
  const task = { id: 't', title: 'T', status: 'open', updatedAt: at, failedApproaches: [note] };

  it('makes a failed task wait longer each time, until someone changes it', () => {
    const waited = (t) => (taskRetryAtMs(t) - Date.parse(at)) / MINUTE;
    assert.equal(waited(task), 15);
    assert.equal(waited({ ...task, failedApproaches: [note, note] }), 60);
    assert.equal(waited({ ...task, failedApproaches: Array(20).fill(note) }), 24 * 60);
    assert.equal(taskRetryAtMs({ ...task, updatedAt: '2027-01-01T00:01:00.000Z' }), 0);
    assert.equal(taskRetryAtMs({ ...task, failedApproaches: [] }), 0);
  });

  it('does not plan new work because failed tasks are waiting', () => {
    const now = new Date().toISOString();
    const waiting = { ...task, updatedAt: now, failedApproaches: [{ ...note, createdAt: now }] };
    const decision = shouldScoutReplenish({ tasks: Array(4).fill(waiting), lowWaterMark: 4 });
    assert.equal(decision.shouldRun, false);
  });

  it('shows the next worker what failed', () => {
    const prompt = buildWorkerPrompt({ project: 'p', task, priorWork: '- on main: abc' });
    assert.match(prompt, /## What Failed Before[\s\S]*push refused/);
    assert.match(prompt, /## Recent Work on the Same Files[\s\S]*abc/);
  });
});
