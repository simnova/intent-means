import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { attachAgentDm } from './lan-agent-dm.mjs';
import { runCoordCli } from './lan-coord.mjs';
import { main as runDmCli } from './lan-dm.mjs';
import { cursorScopeKey, cursorStatePath, getSavedCursor, readCursorState } from './lan-state.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function capture(fn) {
  const out = [];
  const err = [];
  const io = {
    out: (s) => out.push(String(s)),
    err: (s) => err.push(String(s)),
  };
  const code = await fn(io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function writeFakeAgent(filePath, dumpPathEnvName = 'DUMP_PATH') {
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const dumpPath = process.env.${dumpPathEnvName};
const payload = {
  argv: process.argv.slice(2),
  env: {
    INTENTMEANS_AGENT_ID: process.env.INTENTMEANS_AGENT_ID || null,
    INTENTMEANS_SESSION_ID: process.env.INTENTMEANS_SESSION_ID || null,
    INTENTMEANS_PROJECT: process.env.INTENTMEANS_PROJECT || null,
    INTENTMEANS_TASK: process.env.INTENTMEANS_TASK || null,
    INTENTMEANS_CONFIG: process.env.INTENTMEANS_CONFIG || null,
    HAS_SECRET_TOKEN: process.env.SECRET_TOKEN || null,
    HAS_FROM_FILE: process.env.FROM_FILE || null,
    HAS_UNSET_ME: Object.prototype.hasOwnProperty.call(process.env, 'UNSET_ME') ? process.env.UNSET_ME : null,
  },
};
if (dumpPath) fs.writeFileSync(dumpPath, JSON.stringify(payload));
process.exit(0);
`;
  writeFileSync(filePath, script, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

describe('lan dm integration (launcher + cursors + coord inbox/watch)', () => {
  let tmpDir;
  let server;
  let ownerToken;
  let owner;
  let configPath;
  let configDir;
  let nodeId;
  let nodeToken;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'im-dm-int-'));
    const dataDir = path.join(tmpDir, 'server');
    server = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    attachAgentDm(server, { dataDir });

    ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });

    // Join a node to get a node config (like a real worker).
    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'dm-int-node',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    nodeId = joined.nodeId;
    nodeToken = joined.token;
    configDir = path.join(tmpDir, 'config');
    mkdirSync(configDir, { recursive: true });
    configPath = path.join(configDir, 'lan-node.json');
    writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: server.url, token: nodeToken, nodeId }, null, 2),
    );
  });

  after(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('launcher dry-run registers nothing and does not claim', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'dryrun task',
      description: 'GOAL: x\nSUCCESS: y',
      priority: 1,
    });
    const secretFile = path.join(
      configDir,
      'agent-dm',
      encodeURIComponent('intent-means'),
      `${encodeURIComponent(`opencode-${task.id}`)}.json`,
    );

    const res = await capture((io) =>
      runCoordCli(
        [
          '--config',
          configPath,
          'launch',
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--agent',
          'opencode',
          '--agent-cmd',
          process.execPath,
          '--dry-run',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(res.code, 0, res.err || res.out);
    const data = JSON.parse(res.out);
    assert.equal(data.dryRun, true);
    assert.equal(data.claimState, 'dry_run');
    assert.equal(data.registration.status, 'skipped_dry_run');
    assert.equal(data.identity, `opencode-${task.id}`);
    assert.ok(typeof data.sessionId === 'string' && data.sessionId.startsWith('ses_'));
    assert.equal(existsSync(secretFile), false);

    const agents = await owner.request('/api/lan/projects/intent-means/agents');
    assert.ok(!agents.agents.some((a) => a.agentId === `opencode-${task.id}`));

    const ctx = await owner.getTaskContext('intent-means', task.id);
    assert.notEqual(ctx.task?.status, 'claimed');
    assert.ok(!res.out.includes('imsec_'));
    assert.ok(!res.out.includes('"agentSecret"'));
  });

  it('launcher registers identity, preassigns session, passes env, bootstrap mentions DM inbox', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'launch task',
      description: 'GOAL: do thing\nSUCCESS: done',
      priority: 2,
    });
    const dumpPath = path.join(tmpDir, 'launch-dump.json');
    const fake = path.join(tmpDir, 'fake-agent.mjs');
    writeFakeAgent(fake, 'DUMP_PATH');
    const prevDump = process.env.DUMP_PATH;
    process.env.DUMP_PATH = dumpPath;

    let res;
    try {
      res = await capture((io) =>
        runCoordCli(
          [
            '--config',
            configPath,
            'launch',
            '--project',
            'intent-means',
            '--task',
            task.id,
            '--agent',
            'opencode',
            '--agent-cmd',
            fake,
            '--no-sidecar',
            '--json',
          ],
          io,
        ),
      );
    } finally {
      if (prevDump === undefined) delete process.env.DUMP_PATH;
      else process.env.DUMP_PATH = prevDump;
    }

    assert.equal(res.code, 0, res.err + '\n' + res.out);
    const data = JSON.parse(res.out);
    assert.equal(data.identity, `opencode-${task.id}`);
    assert.ok(typeof data.sessionId === 'string' && data.sessionId.startsWith('ses_'));
    assert.equal(data.registration.status, 'created');
    assert.ok(!res.out.includes('imsec_'));
    assert.ok(!res.out.includes('"agentSecret"'));

    // local secret stored
    const secretFile = path.join(
      configDir,
      'agent-dm',
      encodeURIComponent('intent-means'),
      `${encodeURIComponent(`opencode-${task.id}`)}.json`,
    );
    assert.equal(existsSync(secretFile), true);
    const stored = JSON.parse(readFileSync(secretFile, 'utf8'));
    assert.equal(stored.agentId, `opencode-${task.id}`);
    assert.ok(typeof stored.agentSecret === 'string' && stored.agentSecret.startsWith('imsec_'));

    // agent registered on server
    const agents = await owner.request('/api/lan/projects/intent-means/agents');
    const agent = agents.agents.find((a) => a.agentId === `opencode-${task.id}`);
    assert.ok(agent);
    assert.equal(agent.sessionId, data.sessionId);
    assert.ok(Array.isArray(agent.links));
    assert.ok(agent.links.some((l) => l.taskId === task.id && l.sessionId === data.sessionId));

    // child env/args
    const dumped = JSON.parse(readFileSync(dumpPath, 'utf8'));
    assert.equal(dumped.env.INTENTMEANS_AGENT_ID, `opencode-${task.id}`);
    assert.equal(dumped.env.INTENTMEANS_SESSION_ID, data.sessionId);
    assert.equal(dumped.env.INTENTMEANS_PROJECT, 'intent-means');
    assert.equal(dumped.env.INTENTMEANS_TASK, task.id);
    // bootstrap prompt was passed as last arg and mentions DM inbox
    const prompt = dumped.argv[dumped.argv.length - 1];
    assert.match(prompt, /project: intent-means/);
    assert.match(prompt, new RegExp(`task: ${task.id}`));
    assert.match(prompt, /Read your full assignment from IntentMeans task-context/);
    assert.match(
      prompt,
      new RegExp(`lan-dm\\.mjs .*inbox --project intent-means --agent opencode-${task.id}`),
    );
    assert.match(prompt, new RegExp(`agent-identity: opencode-${task.id}`));
    assert.doesNotMatch(prompt, /\/Users\//);
    assert.doesNotMatch(prompt, /\.md/);
  });

  it('launcher --resume keeps given session id', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'resume task',
      description: 'GOAL: x\nSUCCESS: y',
      priority: 3,
    });
    const dumpPath = path.join(tmpDir, 'resume-dump.json');
    const fake = path.join(tmpDir, 'fake-agent-resume.mjs');
    writeFakeAgent(fake, 'DUMP_PATH');
    const prevDump = process.env.DUMP_PATH;
    process.env.DUMP_PATH = dumpPath;
    const resumeId = '11111111-1111-4111-8111-111111111111';
    let res;
    try {
      res = await capture((io) =>
        runCoordCli(
          [
            '--config',
            configPath,
            'launch',
            '--project',
            'intent-means',
            '--task',
            task.id,
            '--agent',
            'claude',
            '--agent-cmd',
            fake,
            '--resume',
            resumeId,
            '--no-sidecar',
            '--json',
          ],
          io,
        ),
      );
    } finally {
      if (prevDump === undefined) delete process.env.DUMP_PATH;
      else process.env.DUMP_PATH = prevDump;
    }
    assert.equal(res.code, 0, res.err + '\n' + res.out);
    const data = JSON.parse(res.out);
    assert.equal(data.sessionId, resumeId);
    const dumped = JSON.parse(readFileSync(dumpPath, 'utf8'));
    assert.equal(dumped.env.INTENTMEANS_SESSION_ID, resumeId);
    // claude resume should use --resume, not --session-id
    assert.ok(dumped.argv.includes('--resume'));
    assert.ok(dumped.argv.includes(resumeId));
    assert.ok(!dumped.argv.includes('--session-id'));
  });

  it('launcher reports the session id codex wrote during the run', async () => {
    const task = await owner.createTask('intent-means', { title: 'codex capture task' });
    const sessionsDir = path.join(tmpDir, 'codex-sessions');
    const fake = path.join(tmpDir, 'fake-codex.mjs');
    writeFileSync(
      fake,
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
const dir = process.env.INTENTMEANS_CODEX_SESSIONS_DIR;
mkdirSync(dir, { recursive: true });
const payload = { id: 'codex-captured-1', cwd: process.cwd() };
writeFileSync(dir + '/rollout-1.jsonl', JSON.stringify({ type: 'session_meta', payload }));
`,
      { mode: 0o755 },
    );
    const prevDir = process.env.INTENTMEANS_CODEX_SESSIONS_DIR;
    process.env.INTENTMEANS_CODEX_SESSIONS_DIR = sessionsDir;
    let res;
    try {
      res = await capture((io) =>
        runCoordCli(
          [
            ...['--config', configPath, 'launch', '--project', 'intent-means', '--task', task.id],
            ...['--agent', 'codex', '--agent-cmd', fake, '--cwd', realpathSync(tmpDir)],
            ...['--no-sidecar', '--json'],
          ],
          io,
        ),
      );
    } finally {
      if (prevDir === undefined) delete process.env.INTENTMEANS_CODEX_SESSIONS_DIR;
      else process.env.INTENTMEANS_CODEX_SESSIONS_DIR = prevDir;
    }
    assert.equal(res.code, 0, res.err + '\n' + res.out);
    const data = JSON.parse(res.out);
    assert.equal(data.sessionId, 'codex-captured-1');
    assert.deepEqual(data.sessionCapture, { status: 'captured', source: 'codex-sessions' });
  });

  it('launcher applies --unset-env and --env-from without leaking values', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'env task',
      description: 'GOAL: x\nSUCCESS: y',
      priority: 4,
    });
    const dumpPath = path.join(tmpDir, 'env-dump.json');
    const fake = path.join(tmpDir, 'fake-agent-env.mjs');
    writeFakeAgent(fake, 'DUMP_PATH');
    const envFile = path.join(tmpDir, 'child.env');
    writeFileSync(
      envFile,
      '# comment\nexport FROM_FILE=loaded-secret-value\nUNSET_ME=should-not-be-used\n\n',
    );
    const prevDump = process.env.DUMP_PATH;
    const prevUnset = process.env.UNSET_ME;
    process.env.DUMP_PATH = dumpPath;
    process.env.UNSET_ME = 'inherited-secret';
    let res;
    try {
      res = await capture((io) =>
        runCoordCli(
          [
            '--config',
            configPath,
            'launch',
            '--project',
            'intent-means',
            '--task',
            task.id,
            '--agent',
            'opencode',
            '--agent-cmd',
            fake,
            '--unset-env',
            'UNSET_ME',
            '--env-from',
            envFile,
            '--no-sidecar',
            '--json',
          ],
          io,
        ),
      );
    } finally {
      if (prevDump === undefined) delete process.env.DUMP_PATH;
      else process.env.DUMP_PATH = prevDump;
      if (prevUnset === undefined) delete process.env.UNSET_ME;
      else process.env.UNSET_ME = prevUnset;
    }
    assert.equal(res.code, 0, res.err + '\n' + res.out);
    const data = JSON.parse(res.out);
    // names only in result
    assert.deepEqual(data.envControls.unset, ['UNSET_ME']);
    assert.deepEqual(data.envControls.loadedFromFile, ['FROM_FILE', 'UNSET_ME']);
    // no values leaked
    assert.ok(!res.out.includes('loaded-secret-value'));
    assert.ok(!res.out.includes('inherited-secret'));

    const dumped = JSON.parse(readFileSync(dumpPath, 'utf8'));
    assert.equal(dumped.env.HAS_FROM_FILE, 'loaded-secret-value');
    // UNSET_ME was unset then set by env-from (env-from overrides) so child sees env-from value
    assert.equal(dumped.env.HAS_UNSET_ME, 'should-not-be-used');
  });

  it('lan-dm inbox auto cursor + --full + explicit --since', async () => {
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'cursor-a',
          '--json',
        ],
        io,
      ),
    );
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'cursor-b',
          '--json',
        ],
        io,
      ),
    );

    const send1 = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'send',
          '--project',
          'intent-means',
          '--agent',
          'cursor-a',
          '--to',
          'cursor-b',
          '--body',
          'msg1',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(send1.code, 0, send1.err + send1.out);
    const msg1 = JSON.parse(send1.out).message;

    const inbox1 = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--agent',
          'cursor-b',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(inbox1.code, 0, inbox1.err + inbox1.out);
    const d1 = JSON.parse(inbox1.out);
    assert.ok(d1.messages.some((m) => m.seq === msg1.seq));
    assert.equal(d1.cursorState.usedSinceSeq, 0);
    assert.equal(d1.cursorState.full, false);

    const statePath = cursorStatePath(
      path.dirname(configPath),
      nodeId,
      'cursor-b',
      cursorScopeKey('intent-means', { command: 'dm-inbox' }),
    );
    const saved1 = getSavedCursor(readCursorState(statePath));
    assert.equal(typeof saved1, 'number');
    assert.ok(saved1 >= msg1.seq);

    const inbox2 = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--agent',
          'cursor-b',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(inbox2.code, 0, inbox2.err + inbox2.out);
    const d2 = JSON.parse(inbox2.out);
    assert.ok(!d2.messages.some((m) => m.seq === msg1.seq));
    assert.equal(d2.cursorState.usedSinceSeq, saved1);

    const inboxFull = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--agent',
          'cursor-b',
          '--full',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(inboxFull.code, 0, inboxFull.err + inboxFull.out);
    const dFull = JSON.parse(inboxFull.out);
    assert.ok(dFull.messages.some((m) => m.seq === msg1.seq));
    assert.equal(dFull.cursorState.usedSinceSeq, 0);
    assert.equal(dFull.cursorState.full, true);

    const inboxExplicit = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--agent',
          'cursor-b',
          '--since',
          '0',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(inboxExplicit.code, 0, inboxExplicit.err + inboxExplicit.out);
    const dExp = JSON.parse(inboxExplicit.out);
    assert.equal(dExp.cursorState.usedSinceSeq, 0);
    assert.ok(dExp.messages.some((m) => m.seq === msg1.seq));
  });

  it('coord inbox --dm-agent returns a DM that arrives during wait and does not leak DM into project poll', async () => {
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'coord-a',
          '--json',
        ],
        io,
      ),
    );
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'coord-b',
          '--json',
        ],
        io,
      ),
    );

    const baseline = await owner.pollEvents('intent-means', { sinceSeq: 0, waitMs: 0, limit: 1 });
    const since = baseline.latestSeq ?? 0;

    const inboxPromise = capture((io) =>
      runCoordCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--since',
          String(since),
          '--wait-ms',
          '5000',
          '--dm-agent',
          'coord-b',
          '--json',
        ],
        io,
      ),
    );

    await sleep(200);
    const sendRes = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'send',
          '--project',
          'intent-means',
          '--agent',
          'coord-a',
          '--to',
          'coord-b',
          '--body',
          'hello-coord-b',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(sendRes.code, 0, sendRes.err + sendRes.out);
    const sentMsg = JSON.parse(sendRes.out).message;

    const inboxRes = await inboxPromise;
    assert.equal(inboxRes.code, 0, inboxRes.err + inboxRes.out);
    const data = JSON.parse(inboxRes.out);

    assert.ok(data.dm);
    assert.ok(Array.isArray(data.dm.messages));
    assert.ok(data.dm.messages.some((m) => m.seq === sentMsg.seq && m.body === 'hello-coord-b'));

    const projectText = JSON.stringify(data.events ?? []);
    assert.ok(!projectText.includes('hello-coord-b'));
    assert.ok(!projectText.includes(sentMsg.id));

    const polled = await owner.pollEvents('intent-means', { sinceSeq: 0, waitMs: 0, limit: 500 });
    const pollText = JSON.stringify(polled.events ?? []);
    assert.ok(!pollText.includes('hello-coord-b'));
  });

  it('coord inbox dm cursor advances only after delivery and is separate from project cursor', async () => {
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'adv-a',
          '--json',
        ],
        io,
      ),
    );
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'adv-b',
          '--json',
        ],
        io,
      ),
    );

    const sendRes = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'send',
          '--project',
          'intent-means',
          '--agent',
          'adv-a',
          '--to',
          'adv-b',
          '--body',
          'advance-me',
          '--json',
        ],
        io,
      ),
    );
    const msg = JSON.parse(sendRes.out).message;

    const res = await capture((io) =>
      runCoordCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--wait-ms',
          '0',
          '--dm-agent',
          'adv-b',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(res.code, 0, res.err + res.out);
    const data = JSON.parse(res.out);
    assert.ok(data.dm.messages.some((m) => m.seq === msg.seq));

    const dmStatePath = cursorStatePath(
      path.dirname(configPath),
      nodeId,
      'adv-b',
      cursorScopeKey('intent-means', { command: 'dm-inbox' }),
    );
    const dmSaved = getSavedCursor(readCursorState(dmStatePath));
    assert.ok(typeof dmSaved === 'number');
    assert.ok(dmSaved >= msg.seq);

    const projectScope = cursorScopeKey('intent-means', {
      command: 'inbox',
      taskIds: undefined,
      kinds: ['directive', 'progress', 'handoff', 'task_lifecycle', 'update'],
      excludeSelf: false,
      excludeNodeId: undefined,
      excludeAgent: undefined,
    });
    const projectStatePath = cursorStatePath(
      path.dirname(configPath),
      nodeId,
      nodeId /* agentName default */,
      projectScope,
    );
    assert.notEqual(dmStatePath, projectStatePath);

    const res2 = await capture((io) =>
      runCoordCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--wait-ms',
          '0',
          '--dm-agent',
          'adv-b',
          '--json',
        ],
        io,
      ),
    );
    const data2 = JSON.parse(res2.out);
    assert.ok(!data2.dm.messages.some((m) => m.seq === msg.seq));
  });

  it('watch wakes on DM without claiming and reports dm separately', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'watch dm task',
      description: 'GOAL: x\nSUCCESS: y',
      priority: 5,
    });
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'watch-a',
          '--json',
        ],
        io,
      ),
    );
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'watch-b',
          '--json',
        ],
        io,
      ),
    );

    const baseline = await owner.pollEvents('intent-means', { sinceSeq: 0, waitMs: 0, limit: 1 });
    const since = baseline.latestSeq ?? 0;

    const watchPromise = capture((io) =>
      runCoordCli(
        [
          '--config',
          configPath,
          'watch',
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--since',
          String(since),
          '--wait-ms',
          '5000',
          '--dm-agent',
          'watch-b',
          '--json',
        ],
        io,
      ),
    );

    await sleep(200);
    const sendRes = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'send',
          '--project',
          'intent-means',
          '--agent',
          'watch-a',
          '--to',
          'watch-b',
          '--body',
          'wake-watch',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(sendRes.code, 0, sendRes.err + sendRes.out);
    const msg = JSON.parse(sendRes.out).message;

    const watchRes = await watchPromise;
    assert.equal(watchRes.code, 0, watchRes.err + watchRes.out);
    const data = JSON.parse(watchRes.out);
    assert.equal(data.found, true);
    assert.ok(data.dm);
    assert.ok(data.dm.messages.some((m) => m.seq === msg.seq && m.body === 'wake-watch'));
    assert.ok(!JSON.stringify(data.events ?? []).includes('wake-watch'));

    const ctx = await owner.getTaskContext('intent-means', task.id);
    assert.notEqual(ctx.task?.status, 'claimed');
  });

  it('third agent cannot see others DMs through combined coord inbox', async () => {
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'c3-a',
          '--json',
        ],
        io,
      ),
    );
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'c3-b',
          '--json',
        ],
        io,
      ),
    );
    await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'register',
          '--project',
          'intent-means',
          '--agent',
          'c3-c',
          '--json',
        ],
        io,
      ),
    );

    const sendRes = await capture((io) =>
      runDmCli(
        [
          '--config',
          configPath,
          'send',
          '--project',
          'intent-means',
          '--agent',
          'c3-a',
          '--to',
          'c3-b',
          '--body',
          'private-a-b',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(sendRes.code, 0, sendRes.err + sendRes.out);
    const msg = JSON.parse(sendRes.out).message;

    const res = await capture((io) =>
      runCoordCli(
        [
          '--config',
          configPath,
          'inbox',
          '--project',
          'intent-means',
          '--wait-ms',
          '0',
          '--dm-agent',
          'c3-c',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(res.code, 0, res.err + res.out);
    const data = JSON.parse(res.out);
    assert.ok(Array.isArray(data.dm.messages));
    assert.ok(!data.dm.messages.some((m) => m.seq === msg.seq));
    assert.ok(!JSON.stringify(data.dm).includes('private-a-b'));
  });
});
