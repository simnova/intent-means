import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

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
