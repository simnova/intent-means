import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { runCoordCli } from './lan-coord.mjs';
import { main as runDmCli } from './lan-dm.mjs';
import { registerOrResumeAgent } from './lan-dm-shared.mjs';
import { buildAgentCommand } from './lan-team.mjs';
import {
  MessageWatch,
  mayStillRun,
  newTeamSessionId,
  REMEMBER_MS,
  TeamAgentRecords,
  teamAgentId,
} from './lan-team-messages.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = 'intent-means';

// Git variables inherited from a hook would redirect the fixture commands, and
// the supervisor's own, into the repository being committed to.
const envWithoutGit = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

// Stands in for OpenCode: records how it was started. On the first run it records
// progress like a real worker and completes its task.
const FAKE_OPENCODE = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const env = process.env;
// The supervisor also runs it with --version to see which tools are installed.
if (!env.INTENTMEANS_TASK) process.exit(0);
if (env.FAKE_EXIT) {
  appendFileSync(env.RUNS, JSON.stringify({ task: env.INTENTMEANS_TASK, prompt: args.at(-1) }) + '\\n');
  process.exit(Number(env.FAKE_EXIT));
}
const resumed = args.at(-1).startsWith('You have new messages');
const common = ['--config', env.INTENTMEANS_CONFIG, '--project', env.INTENTMEANS_PROJECT];
let progress = null;
if (!resumed) {
  progress = JSON.parse(execFileSync(process.execPath, [env.SCRIPTS + '/lan-coord.mjs', 'progress', ...common,
    '--task', env.INTENTMEANS_TASK, '--summary', 'working', '--json'], { encoding: 'utf8' }));
  execFileSync(process.execPath, [env.SCRIPTS + '/lan-client.mjs', 'task-complete', ...common,
    '--task', env.INTENTMEANS_TASK, '--summary', 'done']);
}
appendFileSync(env.RUNS, JSON.stringify({
  resumed,
  session: args[args.indexOf('--session') + 1],
  prompt: args.at(-1),
  cwd: process.cwd(),
  branch: execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim(),
  agentId: env.INTENTMEANS_AGENT_ID,
  messagesError: progress?.messagesError,
}) + '\\n');
`;

async function until(check, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe('team supervisor messaging', () => {
  let dir;
  let server;
  let owner;
  let configPath;
  let nodeCfg;
  let nodeToken;
  const supervisors = [];

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'im-team-msg-'));
    server = await startLanTeamServer({
      dataDir: path.join(dir, 'server'),
      port: 0,
      host: '127.0.0.1',
      projects: [PROJECT],
    });
    const baseUrl = server.url;
    const ownerToken = readFileSync(path.join(dir, 'server', 'owner-token.txt'), 'utf8').trim();
    owner = new LanTeamClient({ baseUrl, token: ownerToken });
    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: { code: pair.code, nodeName: 'm1', hostname: 'test-host', agents: [] },
    });
    nodeToken = joined.token;
    configPath = path.join(dir, 'lan-node.json');
    writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: baseUrl, nodeId: joined.nodeId, token: joined.token }),
    );
    nodeCfg = { configDir: dir, configPath, nodeId: joined.nodeId };
    await registerOrResumeAgent(new LanTeamClient({ baseUrl, token: joined.token }), nodeCfg, {
      project: PROJECT,
      agentId: 'reviewer',
      harness: 'claude',
    });

    const git = (...args) => execFileSync('git', args, { env: envWithoutGit, stdio: 'ignore' });
    const origin = path.join(dir, 'origin.git');
    const repo = path.join(dir, 'repo');
    git('init', '-q', '--bare', '-b', 'main', origin);
    git('clone', '-q', origin, repo);
    git(
      '-C',
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'first',
    );
    git('-C', repo, 'push', '-q', 'origin', 'HEAD:main');

    const bin = path.join(dir, 'home', '.opencode', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
    writeFileSync(path.join(bin, 'opencode'), FAKE_OPENCODE, { mode: 0o755 });
  });

  after(async () => {
    for (const child of supervisors) child.kill('SIGKILL');
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function startSupervisor(name, { env = {}, flags = [] } = {}) {
    const runs = path.join(dir, `${name}.jsonl`);
    const baseDir = path.join(dir, name);
    const child = spawn(
      process.execPath,
      [
        path.join(scriptsDir, 'lan-team.mjs'),
        'supervise',
        ...['--config', configPath, '--machine', 'm1', '--projects', PROJECT],
        ...['--repo', `${PROJECT}=${path.join(dir, 'repo')}`, '--base-dir', baseDir],
        ...['--poll-ms', '100', '--message-poll-ms', '100', '--max-load-per-cpu', '1000'],
        ...flags,
      ],
      {
        env: {
          ...envWithoutGit,
          HOME: path.join(dir, 'home'),
          SCRIPTS: scriptsDir,
          RUNS: runs,
          ...env,
        },
        stdio: 'ignore',
      },
    );
    supervisors.push(child);
    const readRuns = () =>
      existsSync(runs)
        ? readFileSync(runs, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [];
    const log = () => {
      const file = path.join(baseDir, 'logs', 'supervisor.log');
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    };
    return { child, readRuns, log };
  }

  const stop = (child) =>
    new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });

  /** Keeps a task from being picked up by the supervisors of later tests. */
  const putAway = async (id) => {
    const { task } = await owner.getTaskContext(PROJECT, id, { full: true });
    await owner.updateTask(PROJECT, id, { status: 'deferred', expectedVersion: task.version });
  };

  const send = (to, body) =>
    runDmCli(
      [
        'send',
        '--config',
        configPath,
        '--project',
        PROJECT,
        '--agent',
        'reviewer',
        '--to',
        to,
        '--body',
        body,
      ],
      { out: () => {}, err: () => {} },
    );

  it('restarts a finished worker in its own session, once per message', async () => {
    const task = await owner.createTask(PROJECT, { title: 'Fix it', description: 'x' });
    const first = startSupervisor('wake');
    const [run] = await until(
      () => first.readRuns().length === 1 && first.readRuns(),
      'the task run',
    );
    assert.equal(run.agentId, teamAgentId('m1', 'opencode', task.id));
    assert.match(run.prompt, /No messages are waiting for you/);
    assert.equal(run.messagesError, undefined);
    await until(() => !existsSync(run.cwd), 'the worktree to be removed');

    // The agent stays reachable after a supervisor restart.
    await stop(first.child);
    const second = startSupervisor('wake');
    await send(run.agentId, 'Please add a test');
    const runs = await until(
      () => second.readRuns().length === 2 && second.readRuns(),
      'the restart',
    );
    assert.equal(runs[1].resumed, true);
    assert.equal(runs[1].session, run.session);
    assert.equal(runs[1].cwd, run.cwd);
    assert.equal(runs[1].branch, run.branch);
    assert.match(runs[1].prompt, /from="reviewer">\nPlease add a test\n/);

    await until(() => /finished answering messages/.test(second.log()), 'the restart to finish');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(second.readRuns().length, 2);
    await stop(second.child);
  });

  it("shows new messages once in the progress output, without the sender's own", async () => {
    const task = await owner.createTask(PROJECT, { title: 'Progress', description: 'x' });
    const node = new LanTeamClient({ baseUrl: server.url, token: nodeToken });
    await node.claimTask(PROJECT, task.id, { agent: 'opencode' });
    await registerOrResumeAgent(node, nodeCfg, { project: PROJECT, agentId: 'builder' });
    const progress = async () => {
      const out = [];
      await runCoordCli(
        [
          'progress',
          '--config',
          configPath,
          '--project',
          PROJECT,
          '--task',
          task.id,
          '--summary',
          's',
          '--dm-agent',
          'builder',
          '--json',
        ],
        { out: (s) => out.push(s), err: () => {} },
      );
      return JSON.parse(out.join('')).messages?.map(({ from, body }) => ({ from, body }));
    };
    await send('builder', 'hello');
    assert.deepEqual(await progress(), [{ from: 'reviewer', body: 'hello' }]);
    assert.equal(await progress(), undefined);

    // Waiting for an answer is not ended by the question the agent just sent.
    const out = [];
    const startedAt = Date.now();
    await runDmCli(
      [
        'inbox',
        '--config',
        configPath,
        '--project',
        PROJECT,
        '--agent',
        'reviewer',
        '--wait-ms',
        '400',
      ],
      { out: (s) => out.push(s), err: () => {} },
    );
    assert.deepEqual(JSON.parse(out.join('')).messages, []);
    assert.ok(Date.now() - startedAt >= 390);
  });

  it('pauses instead of claiming again and again when workers die at once', async () => {
    const { id } = await owner.createTask(PROJECT, { title: 'No credits', description: 'x' });
    const sup = startSupervisor('dying', { env: { FAKE_EXIT: '1' } });
    try {
      await until(() => /pausing small claims/.test(sup.log()), 'the pause');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.deepEqual(
        sup.readRuns().map((run) => run.task),
        [id],
        sup.log(),
      );
      const { task } = await owner.getTaskContext(PROJECT, id, { full: true });
      assert.equal(task.status, 'open');
      assert.deepEqual(task.failedApproaches, []);
    } finally {
      await stop(sup.child);
    }
  });

  it('lets the next worker try after a restart and records why it gave up', async () => {
    const [{ id }] = await owner.listTasks(PROJECT, { status: 'open' });
    const sup = startSupervisor('gaveup', { env: { FAKE_EXIT: '0' } });
    try {
      await until(() => /exit=0, no PR/.test(sup.log()), 'the worker to give up');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(sup.readRuns().length, 1, sup.log());
      const { task } = await owner.getTaskContext(PROJECT, id, { full: true });
      assert.match(task.failedApproaches[0].result, /without opening a PR/);
    } finally {
      await stop(sup.child);
      await putAway(id);
    }
  });

  it('stops restarting an agent at --max-wakes', async () => {
    await owner.createTask(PROJECT, { title: 'Second', description: 'x' });
    const sup = startSupervisor('limit', { flags: ['--max-wakes', '1'] });
    const [run] = await until(() => sup.readRuns().length === 1 && sup.readRuns(), 'the task run');
    await send(run.agentId, 'one');
    await until(() => /restart 1 of 1/.test(sup.log()), 'the restart to finish');
    await send(run.agentId, 'two');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(sup.readRuns().length, 2);
    await stop(sup.child);
  });
});

describe('MessageWatch', () => {
  it('settles a quiet project with one request and finds the agent with a message', async () => {
    let newest = 7;
    const inbox = {};
    const asked = [];
    const watch = new MessageWatch(async ({ agentId }, after) => {
      asked.push(agentId);
      const messages = (inbox[agentId] ?? []).filter((seq) => seq > after);
      return { messages, nextSince: newest };
    });
    const records = ['a', 'b', 'c'].map((agentId) => ({ agentId, project: 'p', wokenForSeq: 0 }));
    const pass = async () => {
      asked.length = 0;
      const found = [];
      for await (const { record } of watch.unread(records)) found.push(record.agentId);
      return { found, asked: [...asked] };
    };
    assert.deepEqual(await pass(), { found: [], asked: ['a', 'b', 'c'] });
    assert.deepEqual(await pass(), { found: [], asked: ['a'] });
    newest = 8;
    inbox.c = [8];
    assert.deepEqual(await pass(), { found: ['c'], asked: ['a', 'b', 'c'] });
    records[2].wokenForSeq = 8;
    assert.deepEqual(await pass(), { found: [], asked: ['a', 'c'] });
  });
});

describe('team supervisor messaging helpers', () => {
  it('presets and resumes sessions only where the CLI supports it', () => {
    assert.match(newTeamSessionId('opencode'), /^ses_/);
    assert.equal(newTeamSessionId('codex'), null);
    assert.equal(newTeamSessionId('cursor'), null);
    const claude = (resume) =>
      buildAgentCommand({ agentKind: 'claude', prompt: 'p', cwd: '/w', sessionId: 'abc', resume })
        .args;
    assert.ok(claude(false).join(' ').includes('--session-id abc'));
    assert.ok(claude(true).join(' ').includes('--resume abc'));
  });

  it('treats a recent unfinished run as running only while its process lives', () => {
    const record = { finished: false, lastRunAtMs: 1000, pid: 7 };
    assert.equal(
      mayStillRun(record, 1500, 1000, () => true),
      true,
    );
    assert.equal(
      mayStillRun(record, 1500, 1000, () => false),
      false,
    );
    assert.equal(
      mayStillRun(record, 2001, 1000, () => true),
      false,
    );
    assert.equal(
      mayStillRun({ ...record, finished: true }, 1500, 1000, () => true),
      false,
    );
  });

  it('forgets workers after the reachable time', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'im-team-rec-'));
    try {
      const file = path.join(dir, 'agents.json');
      const records = new TeamAgentRecords(file);
      records.put({ agentId: 'old', lastRunAtMs: 0 });
      records.put({ agentId: 'new', lastRunAtMs: 1000 });
      assert.deepEqual(
        records.reachable(REMEMBER_MS + 500).map((r) => r.agentId),
        ['new'],
      );
      assert.deepEqual([...new TeamAgentRecords(file).records.keys()], ['new']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
