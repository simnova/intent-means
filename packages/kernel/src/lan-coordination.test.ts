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
