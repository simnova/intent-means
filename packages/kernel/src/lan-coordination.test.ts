import { describe, expect, it } from 'vitest';
import {
  assessTaskStall,
  computeProjectCoordinationStatus,
  getUnackedDirectives,
  isTaskDirectiveKind,
  mergeExecutionContext,
  normalizeStringList,
  summarizeTaskCoordination,
  type TaskDirective,
} from './lan-coordination.js';

describe('lan-coordination pure helpers', () => {
  it('merges execution metadata incrementally without clobbering existing fields', () => {
    const t1 = '2026-12-28T06:00:00.000Z';
    const t2 = '2026-12-28T06:05:00.000Z';
    const first = mergeExecutionContext(
      null,
      { branch: 'feat/demo', worktree: 'worktrees/wt', machine: 'm1-macbook-pro' },
      t1,
    );
    expect(first).toEqual({
      branch: 'feat/demo',
      worktree: 'worktrees/wt',
      machine: 'm1-macbook-pro',
      hostname: null,
      commitSha: null,
      prUrl: null,
      updatedAt: t1,
    });

    const second = mergeExecutionContext(
      first,
      { commitSha: 'abc1234', prUrl: 'https://github.com/simnova/intent-means/pull/99' },
      t2,
    );
    expect(second).toEqual({
      branch: 'feat/demo',
      worktree: 'worktrees/wt',
      machine: 'm1-macbook-pro',
      hostname: null,
      commitSha: 'abc1234',
      prUrl: 'https://github.com/simnova/intent-means/pull/99',
      updatedAt: t2,
    });
  });

  it('detects stalled tasks from expired lease, missing progress, unacked directives, and blockers', () => {
    const baseMs = Date.parse('2026-12-28T06:00:00.000Z');
    const directive: TaskDirective = {
      id: 'dir_1',
      seq: 1,
      kind: 'direction_change',
      summary: 'Switch to built-in Turbo cache',
      details: null,
      requiresAck: true,
      issuedBy: 'coordinator',
      issuedByNodeId: 'node_1',
      createdAt: new Date(baseMs).toISOString(),
      acknowledgedAt: null,
      acknowledgedBy: null,
      acknowledgedByNodeId: null,
      ackNote: null,
    };

    const stall = assessTaskStall(
      {
        id: 'task_1',
        title: 'Demo task',
        status: 'claimed',
        claimedAt: new Date(baseMs).toISOString(),
        leaseExpiresAt: new Date(baseMs + 5 * 60_000).toISOString(),
        progress: [
          {
            id: 'prog_1',
            seq: 1,
            stage: 'implementing',
            summary: 'Hit missing env var',
            percent: 40,
            blockers: ['Missing API token'],
            execution: null,
            agent: 'opencode',
            nodeId: 'node_1',
            createdAt: new Date(baseMs + 1 * 60_000).toISOString(),
          },
        ],
        lastProgressAt: new Date(baseMs + 1 * 60_000).toISOString(),
        directives: [directive],
      },
      {
        nowMs: baseMs + 20 * 60_000,
        noProgressMs: 15 * 60_000,
        unackedDirectiveMs: 5 * 60_000,
      },
    );

    expect(stall.stalled).toBe(true);
    expect(stall.reasons).toEqual(['lease_expired', 'no_progress', 'unacked_directive', 'blocked']);
    expect(stall.unackedDirectiveCount).toBe(1);
    expect(stall.activeBlockers).toEqual(['Missing API token']);
  });

  it('clears stall flags once progress is reported and directive is acknowledged', () => {
    const baseMs = Date.parse('2026-12-28T06:00:00.000Z');
    const summary = summarizeTaskCoordination(
      {
        id: 'task_2',
        title: 'Healthy task',
        status: 'claimed',
        claimedAt: new Date(baseMs).toISOString(),
        leaseExpiresAt: new Date(baseMs + 30 * 60_000).toISOString(),
        lastProgressAt: new Date(baseMs + 9 * 60_000).toISOString(),
        progress: [
          {
            id: 'prog_2',
            seq: 1,
            stage: 'testing',
            summary: 'Tests green',
            percent: 80,
            blockers: [],
            execution: null,
            agent: 'opencode',
            nodeId: 'node_1',
            createdAt: new Date(baseMs + 9 * 60_000).toISOString(),
          },
        ],
        directives: [
          {
            id: 'dir_2',
            seq: 1,
            kind: 'direction_change',
            summary: 'Use sidecar tests',
            details: null,
            requiresAck: true,
            issuedBy: 'coordinator',
            issuedByNodeId: 'node_1',
            createdAt: new Date(baseMs + 1 * 60_000).toISOString(),
            acknowledgedAt: new Date(baseMs + 2 * 60_000).toISOString(),
            acknowledgedBy: 'opencode',
            acknowledgedByNodeId: 'node_1',
            ackNote: 'Switched to sidecar tests',
          },
        ],
      },
      { nowMs: baseMs + 10 * 60_000 },
    );

    expect(summary.stall.stalled).toBe(false);
    expect(summary.unackedDirectives).toHaveLength(0);
    expect(summary.progressCount).toBe(1);
    expect(getUnackedDirectives(summary.unackedDirectives)).toHaveLength(0);
  });

  it('computes project-wide coordination status', () => {
    const nowMs = Date.parse('2026-12-28T06:30:00.000Z');
    const status = computeProjectCoordinationStatus(
      'intent-means',
      [
        {
          id: 'task_a',
          title: 'Stalled worker',
          status: 'claimed',
          assignedAgent: 'opencode',
          assignedNodeId: 'node_1',
          claimedAt: '2026-12-28T06:00:00.000Z',
          leaseExpiresAt: '2026-12-28T07:00:00.000Z',
        },
        {
          id: 'task_b',
          title: 'Pending handoff',
          status: 'open',
          pendingHandoff: {
            id: 'hoff_1',
            seq: 1,
            fromAgent: 'claude',
            fromNodeId: 'node_1',
            toAgent: 'codex',
            toNodeId: null,
            reason: 'handoff to implementation lane',
            summary: 'Design complete',
            nextSteps: ['Implement handler'],
            blockers: [],
            execution: null,
            createdAt: '2026-12-28T06:25:00.000Z',
            acceptedAt: null,
            acceptedBy: null,
            acceptedByNodeId: null,
          },
        },
      ],
      { nowMs, noProgressMs: 15 * 60_000 },
    );

    expect(status.totals.claimed).toBe(1);
    expect(status.totals.stalled).toBe(1);
    expect(status.totals.pendingHandoffs).toBe(1);
    expect(isTaskDirectiveKind('direction_change')).toBe(true);
    expect(isTaskDirectiveKind('bogus')).toBe(false);
    expect(normalizeStringList('a, b, a, ')).toEqual(['a', 'b']);
  });
});

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { LanTeamClient, type LanTeamServer, startLanTeamServer } from './lan-team.js';

const tmpRoots: string[] = [];
const servers: LanTeamServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lan-coordination-test-'));
  tmpRoots.push(dir);
  return dir;
}

describe('lan-coordination HTTP & LanTeamClient integration', () => {
  it('supports progress, execution metadata, directives, ack, handoff, stall detection, and persistence', async () => {
    const dataDir = makeDataDir();
    let nowMs = Date.parse('2026-12-28T06:00:00.000Z');
    const server = await startLanTeamServer({
      dataDir,
      port: 0,
      now: () => nowMs,
      projects: ['intent-means'],
    });
    servers.push(server);

    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });

    // Pair two worker nodes
    const pairA = await owner.request<{ code: string }>('/api/lan/pair', {
      method: 'POST',
      body: {},
    });
    const joinedA = await owner.request<{ token: string; nodeId: string }>(
      '/api/lan/pair/exchange',
      {
        method: 'POST',
        body: {
          code: pairA.code,
          nodeName: 'worker-a',
          hostname: 'm1-mac',
          agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
        },
      },
    );
    const workerA = new LanTeamClient({ baseUrl: server.url, token: joinedA.token });

    const pairB = await owner.request<{ code: string }>('/api/lan/pair', {
      method: 'POST',
      body: {},
    });
    const joinedB = await owner.request<{ token: string; nodeId: string }>(
      '/api/lan/pair/exchange',
      {
        method: 'POST',
        body: {
          code: pairB.code,
          nodeName: 'worker-b',
          hostname: 'm4-mac',
          agents: [{ id: 'codex', installed: true, signedIn: true, version: '1.0.0' }],
        },
      },
    );
    const workerB = new LanTeamClient({ baseUrl: server.url, token: joinedB.token });

    // Create task and claim with execution context
    const created = await owner.createTask('intent-means', {
      title: 'Implement coordination demo',
      description: 'Initial assignment',
      priority: 90,
    });
    const claimed = await workerA.claimTask('intent-means', created.id, {
      agent: 'opencode',
      leaseMs: 30 * 60_000,
    });
    expect(claimed.status).toBe('claimed');

    // Record progress with branch, worktree, machine
    const prog1 = await workerA.recordTaskProgress('intent-means', created.id, {
      stage: 'implementing',
      summary: 'Created initial scaffold',
      percent: 25,
      branch: 'feat/coord-demo',
      worktree: 'worktrees/wt-a',
      machine: 'm1-macbook-pro',
      hostname: 'm1-mac',
    });
    expect(prog1.execution?.branch).toBe('feat/coord-demo');
    expect(prog1.execution?.worktree).toBe('worktrees/wt-a');
    expect(prog1.execution?.machine).toBe('m1-macbook-pro');
    expect(prog1.unackedDirectives).toHaveLength(0);
    expect(prog1.stall.stalled).toBe(false);

    // Issue a change of direction through IntentMeans
    nowMs += 2 * 60_000;
    const issued = await owner.issueTaskDirective('intent-means', created.id, {
      kind: 'direction_change',
      summary: 'Switch output format to JSONL and add sidecar test',
      details: 'Do not write to shared root tests directory.',
      issuedBy: 'coordinator',
    });
    expect(issued.directive.seq).toBe(1);
    expect(issued.unackedDirectives).toHaveLength(1);

    // Advance time past unacked SLA (6 min) and verify stall detection flags it
    nowMs += 6 * 60_000;
    const statusBeforeAck = await owner.getProjectCoordinationStatus('intent-means', {
      noProgressMs: 15 * 60_000,
      unackedMs: 5 * 60_000,
    });
    expect(statusBeforeAck.totals.stalled).toBe(1);
    expect(statusBeforeAck.totals.withUnackedDirectives).toBe(1);
    expect(statusBeforeAck.stalledTasks[0]?.stall.reasons).toContain('unacked_directive');

    // Worker checks task-context and sees the unacked directive
    const ctxBeforeAck = await workerA.getTaskContext('intent-means', created.id);
    expect((ctxBeforeAck.unackedDirectives as unknown[]).length).toBe(1);

    // Worker acknowledges directive and records progress
    const acked = await workerA.ackTaskDirective('intent-means', created.id, issued.directive.id, {
      note: 'Switching to JSONL and sidecar test now',
      agent: 'opencode',
    });
    expect(acked.directive.acknowledgedAt).not.toBeNull();
    expect(acked.directive.ackNote).toBe('Switching to JSONL and sidecar test now');
    expect(acked.unackedDirectives).toHaveLength(0);

    await workerA.recordTaskProgress('intent-means', created.id, {
      stage: 'verifying',
      summary: 'Updated to JSONL per directive',
      percent: 70,
      commitSha: 'deadbeef1234',
    });

    const statusAfterAck = await owner.getProjectCoordinationStatus('intent-means');
    expect(statusAfterAck.totals.stalled).toBe(0);
    expect(statusAfterAck.totals.withUnackedDirectives).toBe(0);

    // Worker A hands off to Worker B
    const handoff = await workerA.handoffTask('intent-means', created.id, {
      summary: 'Core JSONL writer done; needs M4 benchmark run',
      reason: 'GPU/M4 benchmark needed',
      nextSteps: ['Run benchmark on M4', 'Attach metrics'],
      targetAgent: 'codex',
      targetNodeId: joinedB.nodeId,
    });
    expect(handoff.task.status).toBe('open');
    expect(handoff.task.pendingHandoff?.id).toBe(handoff.handoff.id);

    // Worker B claims and automatically accepts the handoff + inherits execution metadata
    const claimedB = await workerB.claimTask('intent-means', created.id, {
      agent: 'codex',
      leaseMs: 30 * 60_000,
    });
    expect(claimedB.status).toBe('claimed');
    expect(claimedB.pendingHandoff).toBeNull();
    expect(claimedB.handoffs?.[0]?.acceptedByNodeId).toBe(joinedB.nodeId);
    expect(claimedB.execution?.branch).toBe('feat/coord-demo');
    expect(claimedB.execution?.commitSha).toBe('deadbeef1234');

    // Restart server and confirm directives, progress, execution, and handoffs persisted
    await server.close();
    servers.pop();
    const restarted = await startLanTeamServer({
      dataDir,
      port: 0,
      now: () => nowMs,
      projects: ['intent-means'],
    });
    servers.push(restarted);

    const owner2 = new LanTeamClient({ baseUrl: restarted.url, token: ownerToken });
    const ctxAfterRestart = await owner2.getTaskContext('intent-means', created.id);
    expect((ctxAfterRestart.directives as unknown[]).length).toBe(1);
    expect((ctxAfterRestart.progress as unknown[]).length).toBe(2);
    expect((ctxAfterRestart.handoffs as unknown[]).length).toBe(1);
    expect((ctxAfterRestart.execution as { branch?: string } | null)?.branch).toBe(
      'feat/coord-demo',
    );
  });
});
