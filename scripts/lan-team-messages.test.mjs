import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { main as runDmCli } from './lan-dm.mjs';
import { registerOrResumeAgent } from './lan-dm-shared.mjs';
import { buildAgentCommand } from './lan-team.mjs';
import {
  mayStillRun,
  newTeamSessionId,
  REMEMBER_MS,
  TeamAgentRecords,
  teamAgentId,
} from './lan-team-messages.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = 'intent-means';

// Stands in for OpenCode: records how it was started, reads its inbox like a real
// worker when READ_INBOX is set, and completes its task on the first run.
const FAKE_OPENCODE = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const env = process.env;
const resumed = args.at(-1).startsWith('You have new messages');
const common = ['--config', env.INTENTMEANS_CONFIG, '--project', env.INTENTMEANS_PROJECT];
let inbox = null;
if (resumed && env.READ_INBOX) {
  inbox = JSON.parse(execFileSync(process.execPath, [env.SCRIPTS + '/lan-dm.mjs', 'inbox', ...common,
    '--agent', env.INTENTMEANS_AGENT_ID, '--json'], { encoding: 'utf8' }));
}
if (!resumed) {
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
  bodies: inbox?.messages.map((m) => m.body),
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

    const git = (...args) => execFileSync('git', args, { stdio: 'ignore' });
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
          ...process.env,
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
    const log = () => readFileSync(path.join(baseDir, 'logs', 'supervisor.log'), 'utf8');
    return { child, readRuns, log };
  }

  const stop = (child) =>
    new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });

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
    const first = startSupervisor('wake', { env: { READ_INBOX: '1' } });
    const [run] = await until(
      () => first.readRuns().length === 1 && first.readRuns(),
      'the task run',
    );
    assert.equal(run.agentId, teamAgentId('m1', 'opencode', task.id));
    assert.match(run.prompt, /## Messages From Other Agents/);
    await until(() => !existsSync(run.cwd), 'the worktree to be removed');

    // The agent stays reachable after a supervisor restart.
    await stop(first.child);
    const second = startSupervisor('wake', { env: { READ_INBOX: '1' } });
    await send(run.agentId, 'Please add a test');
    const runs = await until(
      () => second.readRuns().length === 2 && second.readRuns(),
      'the restart',
    );
    assert.equal(runs[1].resumed, true);
    assert.equal(runs[1].session, run.session);
    assert.equal(runs[1].cwd, run.cwd);
    assert.equal(runs[1].branch, run.branch);
    assert.deepEqual(runs[1].bodies, ['Please add a test']);

    await until(() => /finished answering messages/.test(second.log()), 'the restart to finish');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(second.readRuns().length, 2);
    await stop(second.child);
  });

  it('stops restarting an agent at --max-wakes, even when it never reads its messages', async () => {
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
