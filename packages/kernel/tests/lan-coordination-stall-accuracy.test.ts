import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

// Integration coverage for the LAN stall-report fixes in lan-coordination.ts.
// These tests live in tests/ so they must use the public package API
// (LanTeamClient / startLanTeamServer) rather than importing ../src directly
// (see the architecture-rules test C). The server exercises assessTaskStall
// and normalizeStringList through the claim/release/re-claim, progress,
// handoff, and task-context routes.

const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE_MS = Date.parse('2026-12-28T06:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];
const servers: LanTeamServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface StallShape {
  stalled: boolean;
  reasons: string[];
  msSinceLastProgress: number | null;
  activeBlockers: string[];
}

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
  return { nodeId: joined.nodeId, client: joined };
}

async function startServer(dataDir: string, now: () => number): Promise<LanTeamServer> {
  const server = await startLanTeamServer({
    dataDir,
    port: 0,
    projects: ['demo'],
    now,
  });
  servers.push(server);
  return server;
}

async function setup() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'lan-stall-accuracy-'));
  tempDirs.push(dataDir);
  let nowMs = BASE_MS;
  const server = await startServer(dataDir, () => nowMs);
  const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
  const owner = new LanTeamClient({ serverUrl: server.url, token: ownerToken });
  const workerA = await joinWorker(server.url, ownerToken, 'worker-a');
  const workerB = await joinWorker(server.url, ownerToken, 'worker-b');
  return {
    dataDir,
    ownerToken,
    owner,
    workerA,
    workerB,
    setNow(ms: number) {
      nowMs = ms;
    },
    now() {
      return nowMs;
    },
  };
}

async function stallFor(client: LanTeamClient, taskId: string): Promise<StallShape> {
  const ctx = await client.getTaskContext('demo', taskId, { full: true });
  return (ctx as unknown as { stall: StallShape }).stall;
}

async function closeServer(server: LanTeamServer): Promise<void> {
  await server.close();
  const index = servers.indexOf(server);
  if (index >= 0) servers.splice(index, 1);
}

describe('LAN stall reports for re-claimed tasks', () => {
  it('anchors no_progress on the current claim, then on newer progress', async () => {
    const ctx = await setup();
    const task = await ctx.owner.createTask('demo', {
      title: 'Re-claimed stall accuracy task',
      priority: 50,
    });

    // Worker A claims and reports progress (with a blocker) shortly after.
    ctx.setNow(BASE_MS);
    await ctx.workerA.client.claimTask('demo', task.id, {
      agent: 'opencode',
      leaseMs: 12 * HOUR,
    });
    ctx.setNow(BASE_MS + MIN);
    await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Previous holder progress',
      blockers: ['Missing API token'],
    });

    // Three hours pass, then A releases. lastProgressAt is never cleared.
    ctx.setNow(BASE_MS + 3 * HOUR);
    await ctx.workerA.client.releaseTask('demo', task.id, { reason: 'previous holder done' });

    // Worker B re-claims one second later.
    ctx.setNow(BASE_MS + 3 * HOUR + 1_000);
    await ctx.workerB.client.claimTask('demo', task.id, {
      agent: 'opencode',
      leaseMs: 12 * HOUR,
    });

    // Fresh claimant: not blamed for the previous holder's silence, but the
    // blocker from the latest progress entry is still reported.
    let stall = await stallFor(ctx.owner, task.id);
    expect(stall.msSinceLastProgress).toBe(0);
    expect(stall.reasons).not.toContain('no_progress');
    expect(stall.reasons).toContain('blocked');
    expect(stall.activeBlockers).toEqual(['Missing API token']);

    const status = await ctx.owner.getProjectCoordinationStatus('demo', {
      noProgressMs: 15 * MIN,
    });
    const stalledEntry = status.stalledTasks.find((entry) => entry.taskId === task.id);
    expect(stalledEntry?.stall.reasons).toContain('blocked');
    expect(stalledEntry?.stall.reasons).not.toContain('no_progress');

    // Once noProgressMs passes after claimedAt with no new progress, the
    // current claimant is correctly reported as no_progress.
    ctx.setNow(BASE_MS + 3 * HOUR + 1_000 + 15 * MIN);
    stall = await stallFor(ctx.owner, task.id);
    expect(stall.msSinceLastProgress).toBe(15 * MIN);
    expect(stall.reasons).toContain('no_progress');

    // New progress from the current claimant resets the anchor.
    const progressed = await ctx.workerB.client.recordTaskProgress('demo', task.id, {
      summary: 'New holder resumed work',
      blockers: [],
    });
    expect(progressed.stall.msSinceLastProgress).toBe(0);
    expect(progressed.stall.reasons).not.toContain('no_progress');
    expect(progressed.stall.stalled).toBe(false);

    // Progress newer than claimedAt now sets the anchor.
    ctx.setNow(BASE_MS + 3 * HOUR + 1_000 + 15 * MIN + 10 * MIN);
    stall = await stallFor(ctx.owner, task.id);
    expect(stall.msSinceLastProgress).toBe(10 * MIN);
    expect(stall.reasons).not.toContain('no_progress');
    expect(stall.stalled).toBe(false);
  });

  it('anchors on claimedAt when a task has no progress yet (missing lastProgressAt)', async () => {
    const ctx = await setup();
    const task = await ctx.owner.createTask('demo', {
      title: 'Fresh claim without progress',
      priority: 50,
    });

    ctx.setNow(BASE_MS);
    await ctx.workerA.client.claimTask('demo', task.id, {
      agent: 'opencode',
      leaseMs: 12 * HOUR,
    });

    ctx.setNow(BASE_MS + 1_000);
    const stall = await stallFor(ctx.owner, task.id);
    expect(stall.msSinceLastProgress).toBe(1_000);
    expect(stall.reasons).not.toContain('no_progress');
  });

  it('does not throw and ignores invalid persisted timestamps', async () => {
    const ctx = await setup();
    const task = await ctx.owner.createTask('demo', {
      title: 'Corrupt timestamps task',
      priority: 50,
    });

    ctx.setNow(BASE_MS);
    const claimed = await ctx.workerA.client.claimTask('demo', task.id, {
      agent: 'opencode',
      leaseMs: 12 * HOUR,
    });
    expect(claimed.claimedAt).toBe(iso(BASE_MS));
    await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Progress before corruption',
      blockers: [],
    });

    const statePath = path.join(ctx.dataDir, 'lan-state.json');
    const mutateTask = (mutate: (record: Record<string, unknown>) => void) => {
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
        projects: Array<{ id: string; tasks: Array<Record<string, unknown>> }>;
      };
      const project = state.projects.find((entry) => entry.id === 'demo');
      const record = project?.tasks.find((entry) => entry.id === task.id);
      if (!record) throw new Error('task not found in persisted state');
      mutate(record);
      writeFileSync(statePath, JSON.stringify(state, null, 2));
    };
    const restartOwner = async () => {
      const restarted = await startServer(ctx.dataDir, () => ctx.now());
      return new LanTeamClient({ serverUrl: restarted.url, token: ctx.ownerToken });
    };

    // Invalid lastProgressAt / progress timestamps must not poison a valid
    // claimedAt: the anchor falls back to claimedAt.
    mutateTask((record) => {
      record.lastProgressAt = 'garbage';
      const progress = record.progress as Array<Record<string, unknown>>;
      if (progress[0]) progress[0].createdAt = 'garbage';
    });
    let server = servers[servers.length - 1];
    if (!server) throw new Error('running server not found');
    await closeServer(server);
    let owner = await restartOwner();
    ctx.setNow(BASE_MS + 2_000);
    let stall = await stallFor(owner, task.id);
    expect(stall.msSinceLastProgress).toBe(2_000);
    expect(stall.reasons).not.toContain('no_progress');

    // All timestamps invalid: no anchor, no throw, no no_progress.
    mutateTask((record) => {
      record.claimedAt = 'not-a-date';
      record.lastProgressAt = 'also-not-a-date';
      const progress = record.progress as Array<Record<string, unknown>>;
      if (progress[0]) progress[0].createdAt = 'still-not-a-date';
    });
    server = servers[servers.length - 1];
    if (!server) throw new Error('running server not found');
    await closeServer(server);
    owner = await restartOwner();
    stall = await stallFor(owner, task.id);
    expect(stall.msSinceLastProgress).toBeNull();
    expect(stall.reasons).not.toContain('no_progress');
    expect(stall.stalled).toBe(false);
  });
});

describe('long blockers in LAN stall reports', () => {
  it('keeps over-long blockers truncated instead of dropping them', async () => {
    const ctx = await setup();
    const task = await ctx.owner.createTask('demo', {
      title: 'Long blocker task',
      priority: 50,
    });

    ctx.setNow(BASE_MS);
    await ctx.workerA.client.claimTask('demo', task.id, {
      agent: 'opencode',
      leaseMs: 12 * HOUR,
    });

    // 401-character blocker: kept, truncated to 400 with a trailing ellipsis,
    // and still reported as blocked.
    let result = await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Blocked by a very long thing',
      blockers: ['x'.repeat(401)],
    });
    expect(result.progress.blockers).toEqual([`${'x'.repeat(399)}…`]);
    expect(result.progress.blockers[0]).toHaveLength(400);
    expect(result.stall.reasons).toContain('blocked');
    expect(result.stall.activeBlockers).toEqual(result.progress.blockers);

    // An item of exactly maxLen is unchanged.
    result = await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Exactly max length blocker',
      blockers: ['y'.repeat(400)],
    });
    expect(result.progress.blockers).toEqual(['y'.repeat(400)]);

    // Trimming, empty-item removal, and ordinary dedupe still hold.
    result = await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Trim and dedupe',
      blockers: ['  alpha  ', 'alpha', '', '   ', 'beta'],
    });
    expect(result.progress.blockers).toEqual(['alpha', 'beta']);

    // Dedupe happens after truncation: distinct over-long blockers that
    // truncate to the same text collapse to one entry.
    const prefix = 'a'.repeat(399);
    const suffix = 'x'.repeat(10);
    result = await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Dedupe after truncation',
      blockers: [`${prefix}b${suffix}`, `${prefix}c${suffix}`, `${prefix}b${suffix}`],
    });
    expect(result.progress.blockers).toEqual([`${prefix}…`]);

    // No trailing space is left before the ellipsis.
    result = await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Space at truncation boundary',
      blockers: [`${'x'.repeat(398)} yyyyyyyyyy`],
    });
    expect(result.progress.blockers).toEqual([`${'x'.repeat(398)}…`]);

    // maxItems still holds on the progress route (20).
    result = await ctx.workerA.client.recordTaskProgress('demo', task.id, {
      summary: 'Too many blockers',
      blockers: Array.from({ length: 25 }, (_, i) => `blocker-${i}`),
    });
    expect(result.progress.blockers).toHaveLength(20);
    expect(result.progress.blockers[0]).toBe('blocker-0');
    expect(result.progress.blockers[19]).toBe('blocker-19');

    // The handoff route truncates over-long blockers/nextSteps the same way.
    const handoff = await ctx.workerA.client.handoffTask('demo', task.id, {
      summary: 'Handing off with a long blocker',
      blockers: ['B'.repeat(401)],
      nextSteps: ['N'.repeat(401)],
    });
    expect(handoff.handoff.blockers).toEqual([`${'B'.repeat(399)}…`]);
    expect(handoff.handoff.nextSteps).toEqual([`${'N'.repeat(399)}…`]);
    expect(handoff.task.pendingHandoff?.blockers).toEqual([`${'B'.repeat(399)}…`]);
  });

  it('truncates over-long items supplied as a comma-separated string', async () => {
    const ctx = await setup();
    const task = await ctx.owner.createTask('demo', {
      title: 'Comma string blocker task',
      priority: 50,
    });

    ctx.setNow(BASE_MS);
    await ctx.workerA.client.claimTask('demo', task.id, {
      agent: 'opencode',
      leaseMs: 12 * HOUR,
    });

    const result = (await ctx.workerA.client.request(
      `/api/lan/projects/demo/tasks/${task.id}/progress`,
      {
        method: 'POST',
        body: {
          summary: 'Comma-separated blockers',
          blockers: `${'w'.repeat(401)}, short`,
        },
      },
    )) as { progress: { blockers: string[] } };

    expect(result.progress.blockers).toHaveLength(2);
    expect(result.progress.blockers[0]).toHaveLength(400);
    expect(result.progress.blockers[0]?.endsWith('…')).toBe(true);
    expect(result.progress.blockers[1]).toBe('short');
  });
});
