import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LanTeamClient, startLanTeamServer } from '../packages/kernel/dist/index.js';
import { buildBootstrapPrompt, buildLaunchSpec } from './lan-coord.mjs';
import {
  cursorStatePath,
  deliverAndAdvanceCursor,
  getSavedCursor,
  readCursorState,
} from './lan-state.mjs';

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
    await worker.publishUpdate(project, { kind: 'update', summary: 'worker note' });
    const workerSeen = await worker.pollEvents(project, {
      sinceSeq: cursor,
      waitMs: 0,
      excludeSelf: true,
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
});
