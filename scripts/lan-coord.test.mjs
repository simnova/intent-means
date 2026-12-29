import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { runCoordCli } from './lan-coord.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

describe('scripts/lan-coord.mjs CLI', () => {
  let tmpDir;
  let server;
  let ownerCfg;
  let workerCfg;
  let taskId;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lan-coord-cli-test-'));
    server = await startLanTeamServer({
      dataDir: path.join(tmpDir, 'server'),
      port: 0,
      projects: ['intent-means'],
    });
    const ownerToken = readFileSync(path.join(tmpDir, 'server', 'owner-token.txt'), 'utf8').trim();
    ownerCfg = path.join(tmpDir, 'owner.json');
    writeFileSync(ownerCfg, JSON.stringify({ serverUrl: server.url, token: ownerToken }));

    const owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });
    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'cli-worker',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    workerCfg = path.join(tmpDir, 'worker.json');
    writeFileSync(workerCfg, JSON.stringify({ serverUrl: server.url, token: joined.token }));

    const task = await owner.createTask('intent-means', {
      title: 'CLI coordination test task',
      description: 'Exercise full coordination loop via lan-coord.mjs',
      priority: 95,
    });
    taskId = task.id;
  });

  after(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  async function execCli(args) {
    const out = [];
    const code = await runCoordCli(args, {
      out: (line) => out.push(String(line)),
      err: (line) => out.push(String(line)),
    });
    assert.equal(code, 0);
    return JSON.parse(out.join('\n'));
  }

  it('runs claim -> progress -> direct -> watch -> ack -> handoff -> stalled -> complete', async () => {
    const claimed = await execCli([
      '--config',
      workerCfg,
      'claim',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--agent',
      'opencode',
      '--branch',
      'feat/cli-demo',
      '--worktree',
      '/tmp/cli-wt',
      '--machine',
      'm1-test',
      '--json',
    ]);
    assert.equal(claimed.status, 'claimed');
    assert.equal(claimed.execution.branch, 'feat/cli-demo');

    const prog = await execCli([
      '--config',
      workerCfg,
      'progress',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--stage',
      'coding',
      '--percent',
      '50',
      '--summary',
      'Halfway done',
      '--json',
    ]);
    assert.equal(prog.progress.percent, 50);
    assert.equal(prog.unackedDirectives.length, 0);

    const directed = await execCli([
      '--config',
      ownerCfg,
      'direct',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--kind',
      'direction_change',
      '--summary',
      'Include machine hostname in output',
      '--json',
    ]);
    assert.equal(directed.directive.kind, 'direction_change');

    const watched = await execCli([
      '--config',
      workerCfg,
      'watch',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--wait-ms',
      '500',
      '--json',
    ]);
    assert.equal(watched.found, true);
    assert.equal(watched.unackedCount, 1);

    const acked = await execCli([
      '--config',
      workerCfg,
      'ack',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--directive',
      directed.directive.id,
      '--note',
      'Will include hostname',
      '--json',
    ]);
    assert.equal(acked.unackedDirectives.length, 0);
    assert.equal(acked.directive.ackNote, 'Will include hostname');

    const handedOff = await execCli([
      '--config',
      workerCfg,
      'handoff',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--summary',
      'Ready for final verification',
      '--next-steps',
      'Run full check,Complete task',
      '--json',
    ]);
    assert.equal(handedOff.task.status, 'open');
    assert.equal(handedOff.handoff.nextSteps.length, 2);

    const status = await execCli([
      '--config',
      ownerCfg,
      'stalled',
      '--project',
      'intent-means',
      '--json',
    ]);
    assert.equal(status.totals.pendingHandoffs, 1);

    // Re-claim and complete
    await execCli([
      '--config',
      workerCfg,
      'claim',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--agent',
      'opencode',
      '--json',
    ]);
    const done = await execCli([
      '--config',
      workerCfg,
      'complete',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--summary',
      'Completed after directive and handoff',
      '--json',
    ]);
    assert.equal(done.status, 'completed');
  });
});
