import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { buildBootstrapPrompt, buildLaunchSpec } from './lan-coord.mjs';
import {
  cursorScopeKey,
  cursorStatePath,
  deliverAndAdvanceCursor,
  getSavedCursor,
  readCursorState,
} from './lan-state.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

describe('bothy followups', () => {
  let tmpDir;
  let server;
  let owner;
  let ownerToken;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'im-bothy-followups-'));
    server = await startLanTeamServer({
      dataDir: path.join(tmpDir, 'server'),
      port: 0,
      projects: ['intent-means'],
    });
    ownerToken = readFileSync(path.join(tmpDir, 'server', 'owner-token.txt'), 'utf8').trim();
    owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });
  });

  after(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('launcher bootstrap prompt contains only task reference and bootstrap text', () => {
    const prompt = buildBootstrapPrompt({ projectId: 'intent-means', taskId: 'task_abc123' });
    assert.match(prompt, /project: intent-means/);
    assert.match(prompt, /task: task_abc123/);
    assert.match(prompt, /Read your full assignment from IntentMeans task-context/);
    // no local instruction file / no hand-written details
    assert.doesNotMatch(prompt, /\/Users\//);
    assert.doesNotMatch(prompt, /\.md/);
    assert.doesNotMatch(prompt, /RESULT\.md/);
    assert.doesNotMatch(prompt, /BEGIN PROMPT|implementation worker/i);

    const spec = buildLaunchSpec({
      agent: 'opencode',
      projectId: 'intent-means',
      taskId: 'task_abc123',
      configPath: '/tmp/config.json',
      model: 'opencode-go/iceman-contributor-free',
    });
    assert.equal(spec.command, 'opencode');
    assert.ok(spec.args.includes(prompt));
    assert.equal(spec.env.INTENTMEANS_PROJECT, 'intent-means');
    assert.equal(spec.env.INTENTMEANS_TASK, 'task_abc123');
    // command args do not carry a local instruction file
    assert.equal(
      spec.args.some((a) => a.endsWith('.md') || a.includes('/Users/')),
      false,
    );
  });

  it('poll supports waitMs, filters, echo exclusion, and exclusive cursor monotonicity', async () => {
    const project = 'intent-means';
    const before = await owner.pollEvents(project, { sinceSeq: 0 });
    const cursor = before.latestSeq;

    // empty long poll waits (returns no matching events) and advances cursor only as specified
    const waited = await owner.pollEvents(project, {
      sinceSeq: cursor,
      waitMs: 250,
      kind: ['directive'],
    });
    assert.equal(waited.events.length, 0);
    assert.equal(waited.sinceSeq, cursor);
    assert.equal(waited.nextSince, cursor >= 0 ? waited.latestSeq : 0);

    // create two tasks and events
    const a = await owner.createTask(project, {
      title: 'A',
      description: 'GOAL: a\nSUCCESS: a',
      priority: 10,
    });
    const b = await owner.createTask(project, {
      title: 'B',
      description: 'GOAL: b\nSUCCESS: b',
      priority: 9,
    });

    // excludeSelf should hide caller's own events
    await owner.publishUpdate(project, { kind: 'update', summary: 'owner note' });
    const workerPair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: workerPair.code,
        nodeName: 'worker',
        hostname: 'h',
        agents: [{ id: 'codex', installed: true, signedIn: true }],
      },
    });
    const worker = new LanTeamClient({ baseUrl: server.url, token: joined.token });
    // worker publishes its own event
    await worker.publishUpdate(project, { kind: 'update', summary: 'worker note', agent: 'codex' });
    const workerSeen = await worker.pollEvents(project, {
      sinceSeq: cursor,
      waitMs: 0,
      excludeSelf: true,
      selfAgent: 'codex',
    });
    assert.equal(
      workerSeen.events.some((e) => e.summary === 'worker note'),
      false,
    );
    // but worker can see owner events when not excluding self (owner event is not self)
    assert.equal(
      workerSeen.events.some((e) => e.summary === 'owner note'),
      true,
    );

    // filter by task id and kind
    await owner.request(`/api/lan/projects/${project}/tasks/${a.id}/directives`, {
      method: 'POST',
      body: { summary: 'dir for A', kind: 'direction_change' },
    });
    await owner.request(`/api/lan/projects/${project}/tasks/${b.id}/directives`, {
      method: 'POST',
      body: { summary: 'dir for B', kind: 'direction_change' },
    });
    const onlyA = await worker.pollEvents(project, {
      sinceSeq: cursor,
      kind: ['directive'],
      taskId: [a.id],
      waitMs: 0,
    });
    assert.ok(onlyA.events.length >= 1);
    assert.equal(
      onlyA.events.every((e) => e.type.startsWith('task_directive')),
      true,
    );
    assert.equal(
      onlyA.events.every((e) => JSON.stringify(e.payload ?? {}).includes(a.id)),
      true,
    );
    assert.equal(
      onlyA.events.some((e) => JSON.stringify(e.payload ?? {}).includes(b.id)),
      false,
    );

    // exclusive cursor boundary: boundary event never re-returned
    const last = onlyA.events[onlyA.events.length - 1].seq;
    const afterLast = await worker.pollEvents(project, {
      sinceSeq: last,
      kind: ['directive'],
      taskId: [a.id],
      waitMs: 0,
    });
    assert.equal(
      afterLast.events.some((e) => e.seq === last),
      false,
    );

    // long poll returns when a matching event arrives
    const start = Date.now();
    const waiter = worker.pollEvents(project, {
      sinceSeq: afterLast.latestSeq,
      kind: ['directive'],
      taskId: [a.id],
      waitMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 150));
    await owner.request(`/api/lan/projects/${project}/tasks/${a.id}/directives`, {
      method: 'POST',
      body: { summary: 'dir for A later', kind: 'clarification' },
    });
    const got = await waiter;
    assert.ok(
      got.events.some(
        (e) => e.summary === undefined || JSON.stringify(e.payload).includes('dir for A later'),
      ),
    );
    assert.ok(Date.now() - start < 4000);
  });

  it('task-context supports unchanged cacheToken', async () => {
    const project = 'intent-means';
    const t = await owner.createTask(project, {
      title: 'Ctx',
      description: 'GOAL: x\nSUCCESS: y',
      priority: 1,
    });
    const full = await owner.getTaskContext(project, t.id);
    assert.equal(full.unchanged, false);
    assert.equal(typeof full.cacheToken, 'string');
    const again = await owner.getTaskContext(project, t.id, { cacheToken: full.cacheToken });
    assert.equal(again.unchanged, true);
    assert.equal(again.cacheToken, full.cacheToken);
    assert.equal('task' in again, false); // no full payload on unchanged
  });

  it('persists cursors automatically and advances only after delivery (at-least-once)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'im-cursor-'));
    const file = cursorStatePath(dir, 'node1', 'agent1', 'intent-means');
    assert.equal(getSavedCursor(readCursorState(file)), null); // first-call bootstrap

    // simulate delivery failure before cursor save
    await assert.rejects(() =>
      deliverAndAdvanceCursor({
        statePath: file,
        state: {},
        nextSinceSeq: 5,
        deliver: async () => {
          throw new Error('boom');
        },
      }),
    );
    assert.equal(getSavedCursor(readCursorState(file)), null); // not advanced

    // successful delivery advances
    let delivered = false;
    await deliverAndAdvanceCursor({
      statePath: file,
      state: {},
      nextSinceSeq: 5,
      deliver: async () => {
        delivered = true;
      },
    });
    assert.equal(delivered, true);
    assert.equal(getSavedCursor(readCursorState(file)), 5);

    // automatic attach (saved cursor is used by caller logic)
    const state = readCursorState(file);
    assert.equal(getSavedCursor(state), 5);
    rmSync(dir, { recursive: true, force: true });
  });

  it('claim-next skips not-ready tasks and records append-only failed approaches', async () => {
    const project = 'intent-means';
    const notReady = await owner.createTask(project, {
      title: 'vague',
      description: 'short',
      ready: false,
      priority: 999,
    });
    const ready = await owner.createTask(project, {
      title: 'ready',
      description: 'GOAL: do thing\nSUCCESS: thing done',
      priority: 100,
    });
    const claim = await owner.claimNextTask(project, { requireReady: true });
    assert.equal(claim.claimed, true);
    assert.equal(claim.task.id, ready.id);

    const rec = await owner.recordTaskFailedApproach(project, ready.id, {
      approach: 'tried X',
      result: 'failed because Y',
      evidence: 'https://example.com/log',
      agent: 'tester',
    });
    assert.equal(rec.failedApproach.approach, 'tried X');
    assert.equal(rec.failedApproaches.length, 1);
    const rec2 = await owner.recordTaskFailedApproach(project, ready.id, {
      approach: 'tried Z',
      result: 'also failed',
      evidence: 'evt://1',
      agent: 'tester',
    });
    assert.equal(rec2.failedApproaches.length, 2);
    assert.deepEqual(
      rec2.failedApproaches.map((x) => x.approach),
      ['tried X', 'tried Z'],
    );

    const ctx = await owner.getTaskContext(project, ready.id);
    assert.equal(ctx.failedApproaches.length, 2);
    assert.equal(ctx.readiness.ready, true);
    assert.equal(notReady.ready, false);
  });

  it('legacy poll without limit returns all matching events (>200) and does not skip cursor', async () => {
    const project = 'intent-means';
    const before = await owner.pollEvents(project, { sinceSeq: 0 });
    const startSeq = before.latestSeq;
    // create >200 events
    for (let i = 0; i < 210; i++) {
      await owner.publishUpdate(project, { kind: 'note', summary: `bulk-${i}` });
    }
    // legacy call: no limit, no waitMs
    const page = await owner.pollEvents(project, { sinceSeq: startSeq });
    const bulk = page.events.filter(
      (e) => typeof e.summary === 'string' && e.summary.startsWith('bulk-'),
    );
    assert.equal(bulk.length, 210);
    assert.equal(page.hasMore, false);
    // nextSince should be at end
    assert.equal(page.nextSince, page.latestSeq);
  });

  it('excludeSelf excludes by agent identity, not node id (same-node coordinator visible)', async () => {
    const project = 'intent-means';
    const before = await owner.pollEvents(project, { sinceSeq: 0 });
    const since = before.latestSeq;
    // owner issues a directive-like update as coordinator identity
    await owner.publishUpdate(project, {
      kind: 'update',
      summary: 'coord-msg',
      agent: 'coordinator-agent',
    });
    // worker agent on different identity should see coordinator message when excluding self
    const workerPair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: workerPair.code,
        nodeName: 'worker2',
        hostname: 'h',
        agents: [{ id: 'codex', installed: true, signedIn: true }],
      },
    });
    const worker = new LanTeamClient({ baseUrl: server.url, token: joined.token });
    const seen = await worker.pollEvents(project, {
      sinceSeq: since,
      excludeSelf: true,
      selfAgent: 'worker-agent',
    });
    assert.equal(
      seen.events.some((e) => e.summary === 'coord-msg'),
      true,
    );
    // but excluding the coordinator agent hides it
    const hidden = await worker.pollEvents(project, {
      sinceSeq: since,
      excludeAgent: ['coordinator-agent'],
    });
    assert.equal(
      hidden.events.some((e) => e.summary === 'coord-msg'),
      false,
    );
  });

  it('filtered poll cursor does not advance unfiltered cursor scope', async () => {
    const project = 'intent-means';
    const dir = mkdtempSync(path.join(tmpdir(), 'im-scope-'));
    // simulate two scopes: unfiltered poll vs filtered inbox
    const { cursorScopeKey } = await import('./lan-state.mjs');
    const unfiltered = cursorScopeKey(project, { command: 'poll' });
    const filtered = cursorScopeKey(project, {
      command: 'inbox',
      taskIds: ['task_x'],
      kinds: ['directive'],
    });
    assert.equal(unfiltered, project);
    assert.notEqual(filtered, unfiltered);
    assert.match(filtered, /task_x/);
    const unfilteredPath = cursorStatePath(dir, 'n1', 'a1', unfiltered);
    const filteredPath = cursorStatePath(dir, 'n1', 'a1', filtered);
    assert.notEqual(unfilteredPath, filteredPath);
    // advance filtered only
    await deliverAndAdvanceCursor({
      statePath: filteredPath,
      state: {},
      nextSinceSeq: 99,
      deliver: async () => {},
    });
    assert.equal(getSavedCursor(readCursorState(filteredPath)), 99);
    assert.equal(getSavedCursor(readCursorState(unfilteredPath)), null);
    rmSync(dir, { recursive: true, force: true });
  });

  it('lossy agent ids get distinct cursor files; simple names and determinism are unchanged', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'im-agent-cursor-'));
    // 'bot:a' and 'bot@a' are both valid agent ids but sanitize identically.
    const colonPath = cursorStatePath(dir, 'node1', 'bot:a', 'intent-means');
    const atPath = cursorStatePath(dir, 'node1', 'bot@a', 'intent-means');
    assert.notEqual(colonPath, atPath);
    assert.match(path.basename(colonPath), /^node1__bot_a-[0-9a-f]{12,}/);
    assert.match(path.basename(atPath), /^node1__bot_a-[0-9a-f]{12,}/);
    // Names needing no sanitizing change keep today's exact file name.
    assert.equal(
      path.basename(cursorStatePath(dir, 'node1', 'agent1', 'intent-means')),
      'node1__agent1__intent-means.json',
    );
    assert.equal(
      path.basename(cursorStatePath(dir, 'node.1', 'agent_1', 'my-proj.1')),
      'node.1__agent_1__my-proj.1.json',
    );
    // Deterministic: hash suffixes are stable across calls.
    assert.equal(cursorStatePath(dir, 'node1', 'bot:a', 'intent-means'), colonPath);
    assert.equal(cursorStatePath(dir, 'node1', 'bot@a', 'intent-means'), atPath);
    // Advancing one agent's cursor does not hide the other's unread DMs.
    await deliverAndAdvanceCursor({
      statePath: colonPath,
      state: {},
      nextSinceSeq: 7,
      deliver: async () => {},
    });
    assert.equal(getSavedCursor(readCursorState(colonPath)), 7);
    assert.equal(getSavedCursor(readCursorState(atPath)), null);
    rmSync(dir, { recursive: true, force: true });
  });

  it('long filtered scopes differing only past the old cut get distinct cursor files within 255 bytes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'im-long-scope-'));
    const project = 'intent-means';
    const taskIds = ['a', 'b', 'c', 'd', 'e'].map((c) => `task_${c.repeat(24)}`);
    const scopeFor = (extra) => cursorScopeKey(project, { command: 'poll', taskIds, ...extra });
    const baseScope = scopeFor({});
    assert.ok(baseScope.length > 120);
    // Differing only in the fifth task id.
    const fifthChanged = scopeFor({
      taskIds: [...taskIds.slice(0, 4), `task_${'z'.repeat(24)}`],
    });
    // Same tasks, differing only in kinds / excludeSelf (past the old cut).
    const kindChanged = scopeFor({ kinds: ['directive'] });
    const kindExcluded = scopeFor({ kinds: ['directive'], excludeSelf: true });
    const pathFor = (scope) => cursorStatePath(dir, 'node1', 'agent1', scope);
    assert.notEqual(pathFor(baseScope), pathFor(fifthChanged));
    assert.notEqual(pathFor(baseScope), pathFor(kindChanged));
    assert.notEqual(pathFor(kindChanged), pathFor(kindExcluded));
    // Deterministic for the long scopes too.
    assert.equal(pathFor(fifthChanged), pathFor(fifthChanged));
    // File names stay within 255 bytes including the .tmp-<pid>-<ms> suffix,
    // even with long node, agent, and scope values.
    const longPath = cursorStatePath(dir, 'n'.repeat(300), 'a'.repeat(300), baseScope);
    const worstTmpSuffix = '.tmp-9999999-9999999999999';
    assert.ok(Buffer.byteLength(path.basename(longPath), 'utf8') + worstTmpSuffix.length <= 255);
    assert.notEqual(longPath, cursorStatePath(dir, 'n'.repeat(300), 'a'.repeat(300), fifthChanged));
    // Writing through the temp-suffix path succeeds (no ENAMETOOLONG).
    await deliverAndAdvanceCursor({
      statePath: longPath,
      state: {},
      nextSinceSeq: 3,
      deliver: async () => {},
    });
    assert.equal(getSavedCursor(readCursorState(longPath)), 3);
    rmSync(dir, { recursive: true, force: true });
  });

  it('seeds a new cursor file from the old name only when the old name is unambiguous', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'im-legacy-cursor-'));
    const cursors = path.join(dir, 'state', 'cursors');
    mkdirSync(cursors, { recursive: true });
    const scope = cursorScopeKey('intent-means', { command: 'dm-inbox' });
    const oldScope = scope.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const seed = (agent, sinceSeq) =>
      writeFileSync(
        path.join(cursors, `node1__${agent}__${oldScope}.json`),
        JSON.stringify({ sinceSeq }),
      );

    seed('agent1', 41);
    const seeded = cursorStatePath(dir, 'node1', 'agent1', scope);
    assert.equal(getSavedCursor(readCursorState(seeded)), 41);
    // Only seeds a missing file: a later change to the old one is ignored.
    seed('agent1', 2);
    cursorStatePath(dir, 'node1', 'agent1', scope);
    assert.equal(getSavedCursor(readCursorState(seeded)), 41);

    // 'bot:a' and 'bot@a' both wrote bot_a under the old naming.
    seed('bot_a', 9);
    for (const agent of ['bot:a', 'bot@a']) {
      const ambiguous = cursorStatePath(dir, 'node1', agent, scope);
      assert.equal(readCursorState(ambiguous), null);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('dry-run launch does not claim task or record progress', async () => {
    const project = 'intent-means';
    const t = await owner.createTask(project, {
      title: 'dryrun',
      description: 'GOAL: g\nSUCCESS: s',
      priority: 1,
    });
    const { runCoordCli } = await import('./lan-coord.mjs');
    const configPath = path.join(tmpDir, 'owner-config.json');
    const fs = await import('node:fs');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: server.url, token: ownerToken, nodeId: 'node_test' }),
    );
    let out = '';
    const code = await runCoordCli(
      [
        '--config',
        configPath,
        'launch',
        '--project',
        project,
        '--task',
        t.id,
        '--agent',
        'opencode',
        '--dry-run',
        '--json',
      ],
      {
        out: (s) => {
          out += s;
        },
        err: () => {},
      },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.claimState, 'dry_run');
    // task should still be open (not claimed)
    const ctx = await owner.getTaskContext(project, t.id);
    assert.equal(ctx.task.status, 'open');
  });

  it('tasks stays backward compatible by default and supports opt-in --cached', async () => {
    const project = 'intent-means';
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const fs = await import('node:fs');
    const dir = mkdtempSync(path.join(tmpdir(), 'im-tasks-cache-'));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: server.url, token: ownerToken, nodeId: 'node_tasks' }),
    );
    const run = async (extra) =>
      JSON.parse(
        (
          await execFileAsync(
            process.execPath,
            [
              'scripts/lan-client.mjs',
              '--config',
              configPath,
              'tasks',
              '--project',
              project,
              '--json',
              ...extra,
            ],
            { encoding: 'utf8' },
          )
        ).stdout,
      );
    const first = await run([]);
    const second = await run([]);
    assert.ok(first.tasks.length > 0);
    assert.equal(second.unchanged ?? false, false);
    assert.equal(second.tasks.length, first.tasks.length);
    // Default calls persisted the token, so an opt-in --cached read is unchanged.
    const cached1 = await run(['--cached']);
    assert.equal(cached1.unchanged, true);
    assert.equal(cached1.tasks.length, 0);
    const full = await run(['--cached', '--full']);
    assert.equal(full.unchanged ?? false, false);
    assert.equal(full.tasks.length, first.tasks.length);
    rmSync(dir, { recursive: true, force: true });
  });
});
