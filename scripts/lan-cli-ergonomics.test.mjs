import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { runCoordCli } from './lan-coord.mjs';
import { attachMissionBriefs } from './lan-mission.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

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

  it('accepts valid intent IDs on task-create and rejects unknown or foreign ones with 400', async () => {
    const valid = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'create with valid intent',
      '--intent',
      'OUT-A',
      '--json',
    ]);
    assert.equal(valid.status, 0, valid.stderr);
    const validBody = JSON.parse(valid.stdout);
    assert.equal(validBody.intentId ?? validBody.task?.intentId, 'OUT-A');

    const projectIntent = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'create with project intent',
      '--intent',
      'intent:prj_intentmeans',
      '--json',
    ]);
    assert.equal(projectIntent.status, 0, projectIntent.stderr);

    const before = (await owner.listTasks('intent-means')).length;
    for (const bad of ['NO-SUCH-INTENT', 'intent:prj_other']) {
      const rejected = await runClient([
        '--config',
        workerCfg,
        'task-create',
        '--project',
        'intent-means',
        '--title',
        `create with bad intent ${bad}`,
        '--intent',
        bad,
        '--json',
      ]);
      assert.notEqual(rejected.status, 0);
      assert.match(
        rejected.stderr,
        new RegExp(`Intent node "${bad}" was not found in project "intent-means"`),
      );
    }
    const direct = await fetch(`${server.url}/api/lan/projects/intent-means/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${JSON.parse(readFileSync(workerCfg, 'utf8')).token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'direct bad intent', intentId: 'NO-SUCH-INTENT' }),
    });
    assert.equal(direct.status, 400);
    const directBody = await direct.json();
    assert.equal(directBody.error, 'UNKNOWN_INTENT');
    assert.equal(
      directBody.message,
      'Intent node "NO-SUCH-INTENT" was not found in project "intent-means"',
    );

    // Omitting intentId, or sending null, stays allowed.
    const omitted = await fetch(`${server.url}/api/lan/projects/intent-means/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${JSON.parse(readFileSync(workerCfg, 'utf8')).token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'direct omitted intent' }),
    });
    assert.equal(omitted.status, 201);
    const nullIntent = await fetch(`${server.url}/api/lan/projects/intent-means/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${JSON.parse(readFileSync(workerCfg, 'utf8')).token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'direct null intent', intentId: null }),
    });
    assert.equal(nullIntent.status, 201);

    const after = await owner.listTasks('intent-means');
    assert.equal(after.length, before + 2);
    assert.equal(
      after.some((task) => String(task.title).startsWith('create with bad intent')),
      false,
    );
    assert.equal(
      after.some((task) => task.title === 'direct bad intent'),
      false,
    );
  });

  it('lists only unlinked tasks with ?unlinked=true and tasks --unlinked', async () => {
    const linked = await owner.request('/api/lan/projects/intent-means/tasks', {
      method: 'POST',
      body: { title: 'unlinked-filter linked', intentId: 'OUT-A' },
    });
    const unlinked = await owner.request('/api/lan/projects/intent-means/tasks', {
      method: 'POST',
      body: { title: 'unlinked-filter unlinked' },
    });
    const linkedId = linked.id ?? linked.task.id;
    const unlinkedId = unlinked.id ?? unlinked.task.id;

    const filtered = await owner.request('/api/lan/projects/intent-means/tasks?unlinked=true');
    const ids = filtered.tasks.map((task) => task.id);
    assert.ok(ids.includes(unlinkedId));
    assert.equal(ids.includes(linkedId), false);
    for (const task of filtered.tasks) {
      assert.ok(task.intentId === null || task.intentId === undefined || task.intentId === '');
    }

    const all = await owner.request('/api/lan/projects/intent-means/tasks?unlinked=false');
    const allIds = all.tasks.map((task) => task.id);
    assert.ok(allIds.includes(linkedId));
    assert.ok(allIds.includes(unlinkedId));

    const cli = await runClient([
      '--config',
      workerCfg,
      'tasks',
      '--project',
      'intent-means',
      '--unlinked',
      '--json',
    ]);
    assert.equal(cli.status, 0, cli.stderr);
    const cliIds = JSON.parse(cli.stdout).tasks.map((task) => task.id);
    assert.ok(cliIds.includes(unlinkedId));
    assert.equal(cliIds.includes(linkedId), false);

    const help = await runClient(['--help']);
    assert.match(help.stdout, /--unlinked/);
  });

  it('filters tasks by --intent <id>, trims the id, and combines with --status', async () => {
    const a1 = await owner.request('/api/lan/projects/intent-means/tasks', {
      method: 'POST',
      body: { title: 'intent-filter OUT-A open', intentId: 'OUT-A' },
    });
    const root = await owner.request('/api/lan/projects/intent-means/tasks', {
      method: 'POST',
      body: { title: 'intent-filter root open', intentId: 'intent:prj_intentmeans' },
    });
    const a1Id = a1.id ?? a1.task.id;
    const rootId = root.id ?? root.task.id;

    const api = await owner.request('/api/lan/projects/intent-means/tasks?intentId=%20OUT-A%20');
    const apiIds = api.tasks.map((task) => task.id);
    assert.ok(apiIds.includes(a1Id));
    assert.equal(apiIds.includes(rootId), false);
    for (const task of api.tasks) assert.equal(task.intentId, 'OUT-A');

    const cli = await runClient([
      '--config',
      workerCfg,
      'tasks',
      '--project',
      'intent-means',
      '--intent',
      ' OUT-A ',
      '--json',
    ]);
    assert.equal(cli.status, 0, cli.stderr);
    const cliTasks = JSON.parse(cli.stdout).tasks;
    const cliIds = cliTasks.map((task) => task.id);
    assert.ok(cliIds.includes(a1Id));
    assert.equal(cliIds.includes(rootId), false);
    for (const task of cliTasks) assert.equal(task.intentId, 'OUT-A');

    const claimed = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(a1Id)}/claim`,
      { method: 'POST', body: {} },
    );
    assert.ok(claimed);
    const openOnly = await runClient([
      '--config',
      ownerCfg,
      'tasks',
      '--project',
      'intent-means',
      '--intent',
      'OUT-A',
      '--status',
      'open',
      '--json',
    ]);
    assert.equal(openOnly.status, 0, openOnly.stderr);
    const openTasks = JSON.parse(openOnly.stdout).tasks;
    assert.equal(
      openTasks.some((task) => task.id === a1Id),
      false,
    );
    for (const task of openTasks) {
      assert.equal(task.intentId, 'OUT-A');
      assert.equal(task.status, 'open');
    }
    const claimedOnly = await owner.request(
      '/api/lan/projects/intent-means/tasks?intentId=OUT-A&status=claimed',
    );
    assert.ok(claimedOnly.tasks.some((task) => task.id === a1Id));
    for (const task of claimedOnly.tasks) {
      assert.equal(task.intentId, 'OUT-A');
      assert.equal(task.status, 'claimed');
    }

    const help = await runClient(['--help']);
    assert.match(help.stdout, /--intent <id>/);
    assert.match(help.stdout, /\?intentId=<id>/);
  });

  it('rejects combining intentId with unlinked=true (API 400 and CLI usage error)', async () => {
    await assert.rejects(
      owner.request('/api/lan/projects/intent-means/tasks?intentId=OUT-A&unlinked=true'),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.body?.error, 'CONFLICTING_FILTERS');
        assert.match(error.body?.message ?? '', /cannot be combined/);
        return true;
      },
    );
    // unlinked=false does not conflict with an intent filter.
    const ok = await owner.request(
      '/api/lan/projects/intent-means/tasks?intentId=OUT-A&unlinked=false',
    );
    for (const task of ok.tasks) assert.equal(task.intentId, 'OUT-A');

    const cli = await runClient([
      '--config',
      workerCfg,
      'tasks',
      '--project',
      'intent-means',
      '--intent',
      'OUT-A',
      '--unlinked',
      '--json',
    ]);
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /--intent <id> and --unlinked cannot be combined/);
    assert.equal(cli.stdout.trim(), '');
  });

  it('surfaces structured API error codes such as [UNKNOWN_INTENT] in CLI stderr', async () => {
    const created = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'error code surfacing task',
      '--intent',
      'OUT-A',
      '--json',
    ]);
    assert.equal(created.status, 0, created.stderr);
    const taskId = JSON.parse(created.stdout).id ?? JSON.parse(created.stdout).task.id;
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
    ]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /^Error: \[UNKNOWN_INTENT\] .*NO-SUCH-INTENT.*\(status 400\)/m);

    const missing = await runClient([
      '--config',
      workerCfg,
      'task-context',
      '--project',
      'intent-means',
      '--task',
      'task_does_not_exist',
    ]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /^Error: \[[A-Z_]+\] .*\(status 404\)/m);
  });

  async function createAndClaim(title) {
    const task = await owner.createTask('intent-means', {
      title,
      intentId: 'intent:prj_intentmeans',
    });
    const claimed = await runClient([
      '--config',
      workerCfg,
      'task-claim',
      '--project',
      'intent-means',
      '--task',
      task.id,
      '--agent',
      'opencode',
      '--json',
    ]);
    assert.equal(claimed.status, 0, claimed.stderr);
    return task.id;
  }

  it('completes a task from task-complete --summary-file with multi-line markdown', async () => {
    const taskId = await createAndClaim('lan-client summary file task');
    const summaryPath = path.join(tmpDir, 'lan-client-complete.md');
    const markdown = '## Result\n\n- Merged PR #64\n- **3/3** checks green\n';
    writeFileSync(summaryPath, markdown);
    const done = await runClient([
      '--config',
      workerCfg,
      'task-complete',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--summary-file',
      summaryPath,
      '--json',
    ]);
    assert.equal(done.status, 0, done.stderr);
    const body = JSON.parse(done.stdout);
    const stored = body.resultSummary ?? body.task?.resultSummary ?? '';
    assert.equal(stored, markdown.trimEnd());
    assert.equal(body.status ?? body.task?.status, 'completed');
  });

  it('fails a task from task-complete --failed --summary-file', async () => {
    const taskId = await createAndClaim('lan-client failed summary file task');
    const summaryPath = path.join(tmpDir, 'lan-client-failed.md');
    writeFileSync(summaryPath, 'Failed approach\nsecond line\n');
    const done = await runClient([
      '--config',
      workerCfg,
      'task-complete',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--failed',
      '--summary-file',
      summaryPath,
      '--json',
    ]);
    assert.equal(done.status, 0, done.stderr);
    const body = JSON.parse(done.stdout);
    assert.equal(body.status ?? body.task?.status, 'failed');
    assert.match(String(body.resultSummary ?? body.task?.resultSummary ?? ''), /second line/);
  });

  it('rejects task-complete --summary with --summary-file and a missing summary file with exit 2', async () => {
    const summaryPath = path.join(tmpDir, 'lan-client-both.md');
    writeFileSync(summaryPath, 'from file');
    const both = await runClient([
      '--config',
      workerCfg,
      'task-complete',
      '--project',
      'intent-means',
      '--task',
      'task_missing',
      '--summary',
      'inline',
      '--summary-file',
      summaryPath,
    ]);
    assert.equal(both.status, 2);
    assert.match(both.stderr, /Pass only one of --summary or --summary-file/);

    const missing = await runClient([
      '--config',
      workerCfg,
      'task-complete',
      '--project',
      'intent-means',
      '--task',
      'task_missing',
      '--summary-file',
      path.join(tmpDir, 'does-not-exist.md'),
    ]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Cannot read --summary-file: .*does-not-exist\.md was not found/);
  });

  it('releases a task with task-release --reason-file and rejects conflicts and missing files', async () => {
    const taskId = await createAndClaim('lan-client release reason file task');
    const reasonPath = path.join(tmpDir, 'lan-client-release.md');
    writeFileSync(reasonPath, 'Blocked on review\n- waiting for CI\n');
    const released = await runClient([
      '--config',
      workerCfg,
      'task-release',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--reason-file',
      reasonPath,
      '--json',
    ]);
    assert.equal(released.status, 0, released.stderr);
    const body = JSON.parse(released.stdout);
    assert.equal(body.status ?? body.task?.status, 'open');

    const both = await runClient([
      '--config',
      workerCfg,
      'task-release',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--reason',
      'inline',
      '--reason-file',
      reasonPath,
    ]);
    assert.equal(both.status, 2);
    assert.match(both.stderr, /Pass only one of --reason or --reason-file/);

    const missing = await runClient([
      '--config',
      workerCfg,
      'task-release',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--reason-file',
      path.join(tmpDir, 'no-such-reason.md'),
    ]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Cannot read --reason-file: .*no-such-reason\.md was not found/);
  });

  it('updates a task description from task-update --description-file with multi-line markdown', async () => {
    const created = await runClient([
      '--config',
      workerCfg,
      'task-create',
      '--project',
      'intent-means',
      '--title',
      'lan-client update description file task',
      '--intent',
      'intent:prj_intentmeans',
      '--json',
    ]);
    assert.equal(created.status, 0, created.stderr);
    const taskId = JSON.parse(created.stdout).id;
    const descriptionPath = path.join(tmpDir, 'lan-client-update-description.md');
    const markdown =
      '## Goal\nUpdate descriptions from files.\n\n## Success criteria\n- Multi-line markdown preserved\n';
    writeFileSync(descriptionPath, markdown);
    const updated = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--description-file',
      descriptionPath,
      '--json',
    ]);
    assert.equal(updated.status, 0, updated.stderr);
    const body = JSON.parse(updated.stdout);
    assert.equal(body.description ?? body.task?.description, markdown.trimEnd());
    assert.equal(body.intentId ?? body.task?.intentId, 'intent:prj_intentmeans');

    const inline = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--description',
      'inline description',
      '--intent',
      'OUT-A',
      '--json',
    ]);
    assert.equal(inline.status, 0, inline.stderr);
    const inlineBody = JSON.parse(inline.stdout);
    assert.equal(inlineBody.description ?? inlineBody.task?.description, 'inline description');
    assert.equal(inlineBody.intentId ?? inlineBody.task?.intentId, 'OUT-A');

    const both = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--description',
      'inline',
      '--description-file',
      descriptionPath,
    ]);
    assert.equal(both.status, 2);
    assert.match(both.stderr, /Pass only one of --description or --description-file/);

    const missing = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
      '--description-file',
      path.join(tmpDir, 'no-such-description.md'),
    ]);
    assert.equal(missing.status, 2);
    assert.match(
      missing.stderr,
      /Cannot read --description-file: .*no-such-description\.md was not found/,
    );

    const neither = await runClient([
      '--config',
      workerCfg,
      'task-update',
      '--project',
      'intent-means',
      '--task',
      taskId,
    ]);
    assert.equal(neither.status, 2);
    assert.match(neither.stderr, /Missing required option: --intent/);
  });

  it('documents file-backed task lifecycle flags in lan-client --help', async () => {
    const help = await runClient(['--help']);
    assert.equal(help.status, 0, help.stderr);
    const text = help.stdout + help.stderr;
    assert.match(text, /task-complete .*--summary-file <path>/);
    assert.match(text, /task-release .*--reason-file <path>/);
    assert.match(text, /task-update .*--description-file <path>/);
    assert.match(text, /task-defer .*--reason .*--reason-file .*--expected-version/);
    assert.match(text, /task-hold .*--reason .*--reason-file .*--expected-version/);
    assert.match(text, /task-create .*--deferred.*--hold/);
  });

  it('shows deferred counts in human overview output', async () => {
    const res = await runClient(['--config', ownerCfg, 'overview']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /deferred=\d+/);
    assert.match(res.stdout, /Totals: .*deferred=\d+/);
  });
});
