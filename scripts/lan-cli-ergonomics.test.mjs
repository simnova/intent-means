import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LanTeamClient, startLanTeamServer } from '../packages/kernel/dist/index.js';
import { runCoordCli } from './lan-coord.mjs';
import { attachMissionBriefs } from './lan-mission.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const clientScript = path.join(scriptsDir, 'lan-client.mjs');

function seedHierarchy(dataDir) {
  const hierarchy = {
    version: 1,
    nodes: {
      'intent:prj_intentmeans': {
        id: 'intent:prj_intentmeans',
        level: 'project',
        title: 'IntentMeans',
        purpose: 'Keep humans in control of what software is for.',
        endState: 'Teams can express intent and verify outcomes.',
        constraints: [],
        successCriteria: [],
        parentId: null,
        projects: ['intent-means'],
        sources: [],
        status: 'recorded',
      },
      'OUT-A': {
        id: 'OUT-A',
        level: 'nested',
        title: 'Outcome A',
        purpose: 'Observable outcome A',
        endState: '',
        constraints: [],
        successCriteria: [],
        parentId: 'intent:prj_intentmeans',
        projects: ['intent-means'],
        sources: [],
        status: 'recorded',
      },
      'intent:prj_other': {
        id: 'intent:prj_other',
        level: 'project',
        title: 'Other',
        purpose: 'Other project',
        endState: '',
        constraints: [],
        successCriteria: [],
        parentId: null,
        projects: ['other'],
        sources: [],
        status: 'recorded',
      },
    },
    taskLinks: {},
    snapshots: {},
  };
  writeFileSync(path.join(dataDir, 'intent-hierarchy.json'), JSON.stringify(hierarchy, null, 2));
}

describe('LAN CLI summary files, length errors, and intent linking', () => {
  let tmpDir;
  let server;
  let owner;
  let workerCfg;
  let ownerCfg;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lan-cli-ergonomics-'));
    const dataDir = path.join(tmpDir, 'server');
    server = await startLanTeamServer({
      dataDir,
      port: 0,
      projects: ['intent-means'],
    });
    attachMissionBriefs(server, { dataDir });
    seedHierarchy(dataDir);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    ownerCfg = path.join(tmpDir, 'owner.json');
    writeFileSync(ownerCfg, JSON.stringify({ serverUrl: server.url, token: ownerToken }));
    owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });
    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'ergonomics-worker',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    workerCfg = path.join(tmpDir, 'worker.json');
    writeFileSync(workerCfg, JSON.stringify({ serverUrl: server.url, token: joined.token }));
  });

  after(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function runClient(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [clientScript, ...args], {
        cwd: path.dirname(scriptsDir),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`lan-client timed out: ${args.join(' ')}`));
      }, 30000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
  }

  async function runCoord(args) {
    const out = [];
    const err = [];
    try {
      const code = await runCoordCli(args, {
        out: (line) => out.push(String(line)),
        err: (line) => err.push(String(line)),
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    } catch (error) {
      return {
        code: 1,
        stdout: out.join('\n'),
        stderr: `${err.join('\n')}\n${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  it('records progress and completion from --summary-file, including multiline text', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'summary file task',
      intentId: 'intent:prj_intentmeans',
    });
    const claimed = await runCoord([
      '--config',
      workerCfg,
      'claim',
      '--project',
      'intent-means',
      '--task',
      task.id,
      '--agent',
      'opencode',
      '--json',
    ]);
    assert.equal(claimed.code, 0, claimed.stderr);

    const summaryPath = path.join(tmpDir, 'progress-summary.txt');
    writeFileSync(summaryPath, 'Line one of progress\nLine two of progress\n');
    const progress = await runCoord([
      '--config',
      workerCfg,
      'progress',
      '--project',
      'intent-means',
      '--task',
      task.id,
      '--summary-file',
      summaryPath,
      '--json',
    ]);
    assert.equal(progress.code, 0, progress.stderr || progress.stdout);
    const progressJson = JSON.parse(progress.stdout);
    const recorded =
      progressJson.progress?.summary ??
      progressJson.latestProgress?.summary ??
      progressJson.summary ??
      JSON.stringify(progressJson);
    assert.match(String(recorded), /Line one of progress/);
    assert.match(String(recorded), /Line two of progress/);

    const completePath = path.join(tmpDir, 'complete-summary.txt');
    writeFileSync(completePath, 'Completed from a file\nwith a second line\n');
    const complete = await runCoord([
      '--config',
      workerCfg,
      'complete',
      '--project',
      'intent-means',
      '--task',
      task.id,
      '--summary-file',
      completePath,
      '--json',
    ]);
    assert.equal(complete.code, 0, complete.stderr || complete.stdout);
    const completeJson = JSON.parse(complete.stdout);
    const resultSummary = completeJson.resultSummary ?? completeJson.task?.resultSummary ?? '';
    assert.match(String(resultSummary), /Completed from a file/);
    assert.match(String(resultSummary), /with a second line/);
  });

  it('rejects --summary together with --summary-file', async () => {
    const summaryPath = path.join(tmpDir, 'both.txt');
    writeFileSync(summaryPath, 'from file');
    const result = await runCoord([
      '--config',
      workerCfg,
      'progress',
      '--project',
      'intent-means',
      '--task',
      'task_missing',
      '--summary',
      'inline',
      '--summary-file',
      summaryPath,
    ]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Pass only one of --summary or --summary-file/);
  });

  it('reports the actual summary length and the 2000 character maximum', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'long summary task',
      intentId: 'OUT-A',
    });
    await runCoord([
      '--config',
      workerCfg,
      'claim',
      '--project',
      'intent-means',
      '--task',
      task.id,
      '--json',
    ]);
    const longPath = path.join(tmpDir, 'too-long.txt');
    const longSummary = 'x'.repeat(2001);
    writeFileSync(longPath, longSummary);
    const result = await runCoord([
      '--config',
      workerCfg,
      'progress',
      '--project',
      'intent-means',
      '--task',
      task.id,
      '--summary-file',
      longPath,
    ]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /summary is 2001 characters; must be at most 2000 characters/);

    let serverMessage = '';
    try {
      await owner.recordTaskProgress('intent-means', task.id, { summary: 'y'.repeat(2005) });
    } catch (error) {
      serverMessage = error?.body?.message ?? error?.message ?? String(error);
    }
    assert.match(serverMessage, /summary is 2005 characters; must be at most 2000 characters/);
  });

  it('creates a task from --description-file and rejects combining it with --description', async () => {
    const descriptionPath = path.join(tmpDir, 'description.txt');
    writeFileSync(descriptionPath, 'Description from file\nsecond line\n');
    const created = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'description file task',
      '--intent',
      'OUT-A',
      '--description-file',
      descriptionPath,
      '--json',
    ]);
    assert.equal(created.status, 0, created.stderr);
    const body = JSON.parse(created.stdout);
    const description = body.description ?? body.task?.description ?? '';
    assert.match(description, /Description from file/);
    assert.match(description, /second line/);
    assert.equal(created.stderr.includes('omitted --intent'), false);

    const both = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'both descriptions',
      '--intent',
      'OUT-A',
      '--description',
      'inline',
      '--description-file',
      descriptionPath,
      '--json',
    ]);
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /Pass only one of --description or --description-file/);
  });

  it('warns on stderr when task-create omits --intent and keeps --json stdout parseable', async () => {
    const created = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'unlinked task',
      '--json',
    ]);
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stderr, /omitted --intent/);
    assert.match(created.stderr, /task-update/);
    const body = JSON.parse(created.stdout);
    assert.equal(body.intentId ?? body.task?.intentId ?? null, null);
  });

  it('links an unlinked task with task-update --intent and rejects an unknown intent', async () => {
    const created = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'retroactive link task',
      '--json',
    ]);
    assert.equal(created.status, 0, created.stderr);
    const taskId = JSON.parse(created.stdout).id ?? JSON.parse(created.stdout).task.id;

    const linked = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--intent',
      'OUT-A',
      '--json',
    ]);
    assert.equal(linked.status, 0, linked.stderr + linked.stdout);
    const linkedBody = JSON.parse(linked.stdout);
    assert.equal(linkedBody.intentId ?? linkedBody.task?.intentId, 'OUT-A');

    const unknown = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--intent',
      'NO-SUCH-INTENT',
      '--json',
    ]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /NO-SUCH-INTENT/);
    assert.match(unknown.stderr, /was not found in project/);

    const foreign = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--intent',
      'intent:prj_other',
      '--json',
    ]);
    assert.notEqual(foreign.status, 0);
    assert.match(foreign.stderr, /was not found in project/);

    const tasks = await owner.listTasks('intent-means');
    const stored = tasks.find((task) => task.id === taskId);
    assert.equal(stored.intentId, 'OUT-A');
  });

  it('lets the claiming worker link a claimed task to an intent', async () => {
    const created = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'claimed unlinked task',
      '--json',
    ]);
    const taskId = JSON.parse(created.stdout).id ?? JSON.parse(created.stdout).task.id;
    const claimed = await runCoord([
      '--config',
      workerCfg,
      'claim',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--json',
    ]);
    assert.equal(claimed.code, 0, claimed.stderr);
    const linked = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--intent',
      'intent:prj_intentmeans',
      '--json',
    ]);
    assert.equal(linked.status, 0, linked.stderr + linked.stdout);
    const body = JSON.parse(linked.stdout);
    assert.equal(body.intentId ?? body.task?.intentId, 'intent:prj_intentmeans');
  });
});
