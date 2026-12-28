import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  isTaskDeferred,
  isTaskOpen,
  LanTeamClient,
  type LanTeamServer,
  rankTasks,
  startLanTeamServer,
} from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error root .mjs script has no declaration file
import * as lanTeam from '../../../scripts/lan-team.mjs';

const {
  buildScoutPrompt,
  buildWorkerPrompt,
  computeAdaptiveTargetConcurrency,
  countClaimableTasks,
  parsePrUrlFromOutput,
  parseTeamArgs,
  shouldScoutReplenish,
} = lanTeam;

const tempDirs: string[] = [];
const servers: LanTeamServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) await srv.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function joinWorker(serverUrl: string, ownerToken: string, label: string) {
  const owner = new LanTeamClient({ serverUrl, token: ownerToken });
  const pair = (await owner.request('/api/lan/pair', {
    method: 'POST',
    body: { role: 'agent-worker', label },
  })) as { code: string };
  const joined = await LanTeamClient.join({
    serverUrl,
    code: pair.code,
    nodeName: label,
    agents: [{ id: 'opencode', installed: true, signedIn: true, canDelegate: true }],
  });
  return {
    nodeId: joined.nodeId,
    client: joined,
  };
}

describe('deferred/hold task status and expired-lease auto-reclamation', () => {
  it('excludes deferred and hold tasks from isTaskOpen and rankTasks', () => {
    const t1 = { id: 't1', status: 'deferred', priority: 90, assignedNodeId: null };
    const t2 = { id: 't2', status: 'hold', priority: 80, assignedNodeId: null };
    const t3 = { id: 't3', status: 'open', priority: 20, assignedNodeId: null };
    const tasks = [t1, t2, t3];
    expect(isTaskDeferred(t1)).toBe(true);
    expect(isTaskDeferred(t2)).toBe(true);
    expect(isTaskDeferred(t3)).toBe(false);
    expect(isTaskOpen(t1)).toBe(false);
    expect(isTaskOpen(t2)).toBe(false);
    expect(isTaskOpen(t3)).toBe(true);

    const ranked = rankTasks(tasks, {
      suitableFor: { nodeId: 'node_1', agents: ['opencode'], capabilities: ['opencode'] },
    });
    expect(ranked.map((t) => t.id)).toEqual(['t3']);
  });

  it('skips deferred/hold tasks in claimNextTask, counts them in overview, and auto-reclaims expired leases', async () => {
    let nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    const dataDir = mkdtempSync(path.join(tmpdir(), 'im-team-sup-'));
    tempDirs.push(dataDir);

    const server = await startLanTeamServer({
      dataDir,
      port: 0,
      projects: ['demo'],
      now: () => nowMs,
    });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();

    const w1 = await joinWorker(server.url, ownerToken, 'worker-1');
    const w2 = await joinWorker(server.url, ownerToken, 'worker-2');

    const deferredTask = await w1.client.createTask('demo', {
      title: 'Deferred high-priority task',
      status: 'deferred',
      priority: 95,
    });
    const holdTask = await w1.client.createTask('demo', {
      title: 'Held hardware task',
      status: 'hold',
      priority: 90,
    });
    const openTask = await w1.client.createTask('demo', {
      title: 'Active claimable task',
      priority: 40,
    });

    expect(deferredTask.status).toBe('deferred');
    expect(holdTask.status).toBe('hold');

    const overviewBefore = await w1.client.getTeamOverview();
    const demoProj = overviewBefore.projects.find((p) => p.projectId === 'demo');
    expect(demoProj?.open).toBe(1);
    expect(demoProj?.deferred).toBe(2);
    expect(overviewBefore.totals.deferred).toBe(2);

    // claimNextTask skips deferred and hold, claiming openTask with a 60s lease
    const claim1 = await w1.client.claimNextTask('demo', { agentId: 'opencode', leaseMs: 60_000 });
    expect(claim1.claimed).toBe(true);
    expect(claim1.task?.id).toBe(openTask.id);

    // While lease is active, worker2 gets nothing
    const claimWhileActive = await w2.client.claimNextTask('demo', { agentId: 'opencode' });
    expect(claimWhileActive.claimed).toBe(false);

    // Advance clock past lease expiry (61s) -> worker2 automatically reclaims & claims openTask
    nowMs += 61_000;
    const claimAfterExpiry = await w2.client.claimNextTask('demo', {
      agentId: 'opencode',
      leaseMs: 120_000,
    });
    expect(claimAfterExpiry.claimed).toBe(true);
    expect(claimAfterExpiry.task?.id).toBe(openTask.id);
    expect(claimAfterExpiry.task?.assignedNodeId).toBe(w2.nodeId);

    // Patching an open task to deferred clears assignment and excludes it from future claims
    await w2.client.releaseTask('demo', openTask.id, { reason: 'done testing lease' });
    const ctx = await w1.client.getTaskContext('demo', openTask.id, { full: true });
    const currentVersion = (ctx.task as { version: number }).version;
    const updated = await w1.client.updateTask('demo', openTask.id, {
      status: 'deferred',
      expectedVersion: currentVersion,
    });
    expect(updated.status).toBe('deferred');

    const claimNone = await w2.client.claimNextTask('demo', { agentId: 'opencode' });
    expect(claimNone.claimed).toBe(false);
  });
});

describe('lan-team.mjs scout and adaptive concurrency helpers', () => {
  it('counts only truly claimable open tasks', () => {
    const count = countClaimableTasks([
      { id: '1', status: 'open', assignedNodeId: null },
      { id: '2', status: 'pending', assignedNodeId: null },
      { id: '3', status: 'deferred', assignedNodeId: null },
      { id: '4', status: 'hold', assignedNodeId: null },
      { id: '5', status: 'claimed', assignedNodeId: 'n1' },
      { id: '6', status: 'open', assignedNodeId: null, ready: false },
      { id: '7', status: 'open', assignedNodeId: 'n2' },
    ]);
    expect(count).toBe(2);
  });

  it('decides scout replenishment with low-water mark, cap, and cooldown', () => {
    const openTwo = [
      { id: '1', status: 'open', assignedNodeId: null },
      { id: '2', status: 'open', assignedNodeId: null },
      { id: '3', status: 'deferred', assignedNodeId: null },
    ];
    const d1 = shouldScoutReplenish({
      tasks: openTwo,
      lowWaterMark: 4,
      maxOpenTasks: 8,
      lastScoutAtMs: 0,
      nowMs: 100_000,
      scoutCooldownMs: 60_000,
    });
    expect(d1.shouldRun).toBe(true);
    expect(d1.claimableCount).toBe(2);
    expect(d1.budget).toBe(4);

    const d2 = shouldScoutReplenish({
      tasks: openTwo,
      lowWaterMark: 4,
      maxOpenTasks: 8,
      lastScoutAtMs: 80_000,
      nowMs: 100_000,
      scoutCooldownMs: 60_000,
    });
    expect(d2.shouldRun).toBe(false);
    expect(d2.reason).toBe('cooldown_active');

    const d3 = shouldScoutReplenish({
      tasks: [
        { id: '1', status: 'open', assignedNodeId: null },
        { id: '2', status: 'open', assignedNodeId: null },
        { id: '3', status: 'open', assignedNodeId: null },
        { id: '4', status: 'open', assignedNodeId: null },
      ],
      lowWaterMark: 4,
      maxOpenTasks: 8,
      lastScoutAtMs: 0,
      nowMs: 100_000,
      scoutCooldownMs: 60_000,
    });
    expect(d3.shouldRun).toBe(false);
    expect(d3.reason).toBe('above_low_water_mark');
  });

  it('scales concurrency up on healthy demand and throttles back on load/failures/conflicts', () => {
    const up = computeAdaptiveTargetConcurrency({
      currentTarget: 2,
      activeWorkers: 2,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 4,
      cpuCount: 16,
      maxLoadPerCpu: 0.85,
      lastScaleUpAtMs: 0,
      nowMs: 200_000,
      scaleUpCooldownMs: 60_000,
    });
    expect(up).toEqual({ nextTarget: 3, action: 'scale_up', reason: 'queue_demand' });

    const highLoad = computeAdaptiveTargetConcurrency({
      currentTarget: 3,
      activeWorkers: 3,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 15,
      cpuCount: 16,
      maxLoadPerCpu: 0.85,
    });
    expect(highLoad).toEqual({ nextTarget: 2, action: 'scale_down', reason: 'high_load' });

    const highFailures = computeAdaptiveTargetConcurrency({
      currentTarget: 3,
      activeWorkers: 2,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 2,
      cpuCount: 16,
      recentSuccesses: 1,
      recentFailures: 3,
    });
    expect(highFailures).toEqual({
      nextTarget: 2,
      action: 'scale_down',
      reason: 'high_failure_rate',
    });

    const highConflicts = computeAdaptiveTargetConcurrency({
      currentTarget: 3,
      activeWorkers: 2,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 2,
      cpuCount: 16,
      recentConflicts: 2,
    });
    expect(highConflicts).toEqual({
      nextTarget: 2,
      action: 'scale_down',
      reason: 'high_conflicts',
    });
  });

  it('parses CLI args, PR URLs, and builds prompts cleanly', () => {
    const parsed = parseTeamArgs([
      'supervise',
      '--machine',
      'm4',
      '--projects',
      'intent-means,openclinxr',
      '--repo',
      'intent-means=/Volumes/files/src/intent-means',
      '--scout',
      '--max-workers=4',
    ]);
    expect(parsed.command).toBe('supervise');
    expect(parsed.values.machine).toBe('m4');
    expect(parsed.values['max-workers']).toBe('4');
    expect(parsed.repos['intent-means']).toBe('/Volumes/files/src/intent-means');
    expect(parsed.booleans.has('scout')).toBe(true);

    expect(
      parsePrUrlFromOutput('Opened https://github.com/simnova/intent-means/pull/67 successfully'),
    ).toBe('https://github.com/simnova/intent-means/pull/67');
    expect(parsePrUrlFromOutput('no pr here')).toBeNull();

    const sp = buildScoutPrompt({
      project: 'intent-means',
      missionText: 'OUT-1',
      budget: 3,
      configPath: '/tmp/cfg.json',
      clientScriptPath: '/tmp/lan-client.mjs',
    });
    expect(sp).toContain('task-create --project intent-means');
    expect(sp).toContain('up to 3');

    const wp = buildWorkerPrompt({
      project: 'intent-means',
      task: { id: 'task_abc', title: 'Fix bug', intentId: 'OUT-1', description: 'Details' },
      worktreePath: '/tmp/wt',
      branchName: 'auto/w1',
      machine: 'm4',
      workerId: 'm4-w1',
      agentKind: 'opencode',
      configPath: '/tmp/cfg.json',
      clientScriptPath: '/tmp/lan-client.mjs',
      coordScriptPath: '/tmp/lan-coord.mjs',
    });
    expect(wp).toContain('cd /tmp/wt || exit 1');
    expect(wp).toContain('task-complete --project intent-means --task task_abc');
  });
});
