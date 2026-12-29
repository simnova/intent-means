import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  base64UrlToBuffer,
  certPemToDer,
  computeCertFingerprintSha256,
  computeParallelMetrics,
  DEFAULT_NODE_STALE_HOURS,
  derToCertPem,
  formatMarkdownReport,
  formatTextReport,
  parseParallelMetricsArgs,
} from './parallel-metrics.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(scriptsDir, 'parallel-metrics.mjs');

const NOW_MS = Date.parse('2026-12-28T12:00:00.000Z');
const HOUR_MS = 3_600_000;

const iso = (ms) => new Date(ms).toISOString();
const hoursAgoIso = (hours) => iso(NOW_MS - hours * HOUR_MS);
const hoursFromNowIso = (hours) => iso(NOW_MS + hours * HOUR_MS);

function makeTask(overrides = {}) {
  return {
    id: 't-1',
    taskId: 't-1',
    projectId: 'proj',
    title: 'Task t-1',
    description: null,
    status: 'open',
    resultSummary: null,
    claimedAt: null,
    completedAt: null,
    leaseMs: null,
    leaseExpiresAt: null,
    claimedByAgent: null,
    agent: null,
    assignedAgent: null,
    assignedNodeId: null,
    stale: false,
    updatedAt: '2026-12-20T12:00:00.000Z',
    createdAt: '2026-12-20T12:00:00.000Z',
    ...overrides,
  };
}

function makeClaim(overrides = {}) {
  return {
    id: 'c-1',
    claimId: 'c-1',
    projectId: 'proj',
    nodeId: 'node-1',
    agentId: 'agent-1',
    worktree: '/wt/agent-1',
    branch: 'feat/x',
    files: ['src/a.ts'],
    status: 'active',
    version: 1,
    ttlMs: 900_000,
    createdAt: hoursAgoIso(1),
    updatedAt: hoursAgoIso(1),
    expiresAt: hoursFromNowIso(1),
    ...overrides,
  };
}

function makeNode(overrides = {}) {
  return {
    nodeId: 'node-1',
    id: 'node-1',
    nodeName: 'node-1',
    name: 'node-1',
    hostname: 'mac-1.local',
    platform: 'darwin',
    arch: 'arm64',
    agents: [],
    role: 'worker',
    createdAt: hoursAgoIso(48),
    lastSeenAt: hoursAgoIso(0.1),
    revoked: false,
    ...overrides,
  };
}

function metrics(projectsData, options) {
  return computeParallelMetrics(projectsData, NOW_MS, options);
}

function runCli(args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: scriptsDir,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runCliAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { cwd: scriptsDir });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out after 30s: ${args.join(' ')}`));
    }, 30_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// Pure metrics core: throughput and aggregation
// ---------------------------------------------------------------------------

describe('computeParallelMetrics: throughput', () => {
  test('counts total/open/claimed/completed/failed and expired leases', () => {
    const result = metrics([
      {
        projectId: 'p1',
        projectName: 'Alpha',
        tasks: [
          makeTask({ id: 't-open', status: 'open' }),
          makeTask({
            id: 't-claimed-expired',
            status: 'claimed',
            claimedAt: hoursAgoIso(1),
            leaseExpiresAt: hoursAgoIso(0.5),
          }),
          makeTask({
            id: 't-claimed-live',
            status: 'claimed',
            claimedAt: hoursAgoIso(0.1),
            leaseExpiresAt: hoursFromNowIso(0.5),
          }),
          makeTask({ id: 't-claimed-legacy', status: 'claimed', leaseExpiresAt: null }),
          makeTask({
            id: 't-claimed-edge',
            status: 'claimed',
            leaseExpiresAt: iso(NOW_MS),
          }),
          makeTask({
            id: 't-completed',
            status: 'completed',
            claimedAt: hoursAgoIso(2),
            completedAt: hoursAgoIso(1),
          }),
          makeTask({ id: 't-failed', status: 'failed' }),
          makeTask({ id: 't-pending', status: 'pending' }),
        ],
        claims: [],
      },
    ]);
    assert.equal(result.projectCount, 1);
    const project = result.projects[0];
    assert.equal(project.projectId, 'p1');
    assert.equal(project.projectName, 'Alpha');
    assert.deepEqual(project.throughput, {
      total: 8,
      open: 1,
      claimed: 4,
      expiredLeases: 2,
      completed: 1,
      failed: 1,
      deferred: 0,
      hold: 0,
      completionRatePct: 12.5,
    });
    assert.deepEqual(result.overall.throughput, project.throughput);
    assert.equal(result.generatedAt, iso(NOW_MS));
  });

  test('empty project reports zero rates and null duration stats', () => {
    const result = metrics([{ projectId: 'empty', tasks: [], claims: [] }]);
    assert.deepEqual(result.projects[0].throughput, {
      total: 0,
      open: 0,
      claimed: 0,
      expiredLeases: 0,
      completed: 0,
      failed: 0,
      deferred: 0,
      hold: 0,
      completionRatePct: 0,
    });
    assert.deepEqual(result.projects[0].durations, {
      count: 0,
      minSeconds: null,
      medianSeconds: null,
      p95Seconds: null,
      maxSeconds: null,
    });
    assert.equal(result.projects[0].claims.checked, true);
    assert.equal(result.projects[0].claims.active, 0);
  });

  test('computes per-project and overall completion rate from summed totals', () => {
    const result = metrics([
      {
        projectId: 'p1',
        projectName: 'Alpha',
        tasks: [makeTask({ id: 'p1-done', status: 'completed' })],
        claims: [],
      },
      {
        projectId: 'p2',
        projectName: 'Beta',
        tasks: [
          makeTask({
            id: 'p2-done',
            status: 'completed',
            claimedAt: hoursAgoIso(1),
            completedAt: hoursAgoIso(0.5),
          }),
          makeTask({ id: 'p2-open', status: 'open' }),
          makeTask({ id: 'p2-failed', status: 'failed' }),
        ],
        claims: [],
      },
    ]);
    assert.equal(result.projects[0].throughput.completionRatePct, 100);
    assert.equal(result.projects[1].throughput.completionRatePct, 33.33);
    assert.deepEqual(result.overall.throughput, {
      total: 4,
      open: 1,
      claimed: 0,
      expiredLeases: 0,
      completed: 2,
      failed: 1,
      deferred: 0,
      hold: 0,
      completionRatePct: 50,
    });
  });

  test('counts deferred and hold separately and excludes parked tasks from completion rate', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({ id: 't-open', status: 'open', claimedByAgent: 'claude' }),
          makeTask({ id: 't-completed', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 't-deferred', status: 'deferred', claimedByAgent: 'claude' }),
          makeTask({ id: 't-hold-1', status: 'hold', claimedByAgent: 'claude' }),
          makeTask({ id: 't-hold-2', status: 'hold', claimedByAgent: 'claude' }),
        ],
        claims: [],
      },
    ]);
    const expected = {
      total: 5,
      open: 1,
      claimed: 0,
      expiredLeases: 0,
      completed: 1,
      failed: 0,
      deferred: 1,
      hold: 2,
      completionRatePct: 50,
    };
    assert.deepEqual(result.projects[0].throughput, expected);
    assert.deepEqual(result.overall.throughput, expected);
    assert.deepEqual(result.projects[0].agentModels, [{ agent: 'claude', ...expected }]);
    assert.deepEqual(result.overall.agentModels, [{ agent: 'claude', ...expected }]);
  });

  test('all-parked project reports zero completion when the active denominator is zero', () => {
    const result = metrics([
      {
        projectId: 'parked',
        tasks: [
          makeTask({ id: 't-deferred', status: 'deferred' }),
          makeTask({ id: 't-hold-1', status: 'hold' }),
          makeTask({ id: 't-hold-2', status: 'hold' }),
        ],
        claims: [],
      },
    ]);
    const expected = {
      total: 3,
      open: 0,
      claimed: 0,
      expiredLeases: 0,
      completed: 0,
      failed: 0,
      deferred: 1,
      hold: 2,
      completionRatePct: 0,
    };
    assert.deepEqual(result.projects[0].throughput, expected);
    assert.deepEqual(result.overall.throughput, expected);
    assert.equal(Number.isNaN(result.projects[0].throughput.completionRatePct), false);
  });

  test('accepts { projects, nodes } input and tolerates malformed entries', () => {
    const result = computeParallelMetrics(
      {
        projects: [
          { projectId: 'p1', tasks: [makeTask({ status: 'open' }), null, 'bogus'], claims: null },
          null,
        ],
        nodes: [makeNode({ nodeId: 'n1' })],
      },
      NOW_MS,
    );
    assert.equal(result.projectCount, 1);
    assert.equal(result.projects[0].throughput.total, 1);
    assert.equal(result.projects[0].claims.checked, false);
    assert.equal(result.nodes.checked, true);
    assert.equal(result.nodes.total, 1);
  });

  test('handles invalid projectsData and missing nowMs deterministically', () => {
    const empty = computeParallelMetrics(null, NOW_MS);
    assert.equal(empty.projectCount, 0);
    assert.deepEqual(empty.projects, []);
    assert.equal(empty.nodes.checked, false);
    assert.equal(empty.overall.throughput.total, 0);
    assert.equal(empty.overall.durations.count, 0);
    // Without a numeric nowMs the function falls back to the current clock.
    const live = computeParallelMetrics([{ projectId: 'p', tasks: [], claims: [] }], undefined);
    assert.match(live.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  });
});

// ---------------------------------------------------------------------------
// Task durations and percentiles
// ---------------------------------------------------------------------------

describe('computeParallelMetrics: task durations', () => {
  test('computes min, median, nearest-rank p95, and max in seconds', () => {
    const tasks = [];
    for (let index = 0; index < 20; index += 1) {
      tasks.push(
        makeTask({
          id: `t-${index}`,
          status: 'completed',
          claimedAt: iso(NOW_MS - HOUR_MS),
          completedAt: iso(NOW_MS - HOUR_MS + (index + 1) * 1000),
        }),
      );
    }
    const result = metrics([{ projectId: 'p1', tasks, claims: [] }]);
    assert.deepEqual(result.projects[0].durations, {
      count: 20,
      minSeconds: 1,
      medianSeconds: 10.5,
      p95Seconds: 19,
      maxSeconds: 20,
    });
    assert.deepEqual(result.overall.durations, result.projects[0].durations);
  });

  test('uses the middle value for odd counts and aggregates across projects', () => {
    const taskWithDurationSeconds = (id, seconds) =>
      makeTask({
        id,
        status: 'completed',
        claimedAt: iso(NOW_MS - seconds * 1000),
        completedAt: iso(NOW_MS),
      });
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [taskWithDurationSeconds('a', 10)],
        claims: [],
      },
      {
        projectId: 'p2',
        tasks: [taskWithDurationSeconds('b', 30), taskWithDurationSeconds('c', 20)],
        claims: [],
      },
    ]);
    assert.deepEqual(result.projects[0].durations, {
      count: 1,
      minSeconds: 10,
      medianSeconds: 10,
      p95Seconds: 10,
      maxSeconds: 10,
    });
    assert.deepEqual(result.projects[1].durations, {
      count: 2,
      minSeconds: 20,
      medianSeconds: 25,
      p95Seconds: 30,
      maxSeconds: 30,
    });
    assert.deepEqual(result.overall.durations, {
      count: 3,
      minSeconds: 10,
      medianSeconds: 20,
      p95Seconds: 30,
      maxSeconds: 30,
    });
  });

  test('rounds fractional seconds to two decimals', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({
            id: 'fast',
            status: 'completed',
            claimedAt: iso(NOW_MS - 1234),
            completedAt: iso(NOW_MS),
          }),
          makeTask({
            id: 'zero',
            status: 'completed',
            claimedAt: iso(NOW_MS),
            completedAt: iso(NOW_MS),
          }),
        ],
        claims: [],
      },
    ]);
    assert.deepEqual(result.projects[0].durations, {
      count: 2,
      minSeconds: 0,
      medianSeconds: 0.62,
      p95Seconds: 1.23,
      maxSeconds: 1.23,
    });
  });

  test('ignores non-completed tasks and invalid or negative timestamp pairs', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({
            id: 'ok',
            status: 'completed',
            claimedAt: iso(NOW_MS - 5000),
            completedAt: iso(NOW_MS),
          }),
          makeTask({
            id: 'open-with-times',
            status: 'open',
            claimedAt: iso(NOW_MS - 99_000),
            completedAt: iso(NOW_MS),
          }),
          makeTask({ id: 'no-claimed', status: 'completed', completedAt: iso(NOW_MS) }),
          makeTask({ id: 'no-completed', status: 'completed', claimedAt: hoursAgoIso(1) }),
          makeTask({
            id: 'bad-time',
            status: 'completed',
            claimedAt: 'not-a-date',
            completedAt: iso(NOW_MS),
          }),
          makeTask({
            id: 'backwards',
            status: 'completed',
            claimedAt: iso(NOW_MS),
            completedAt: iso(NOW_MS - 5000),
          }),
        ],
        claims: [],
      },
    ]);
    assert.deepEqual(result.projects[0].durations, {
      count: 1,
      minSeconds: 5,
      medianSeconds: 5,
      p95Seconds: 5,
      maxSeconds: 5,
    });
  });
});

// ---------------------------------------------------------------------------
// Agent/model breakdown
// ---------------------------------------------------------------------------

describe('computeParallelMetrics: agent/model breakdown', () => {
  test('groups by claimedByAgent, then agent, then assignedAgent, then unassigned', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({
            id: 't1',
            status: 'completed',
            claimedByAgent: 'claude',
            agent: 'codex',
            assignedAgent: 'cursor',
          }),
          makeTask({ id: 't2', status: 'failed', agent: 'claude' }),
          makeTask({ id: 't3', status: 'open', assignedAgent: 'codex' }),
          makeTask({ id: 't4', status: 'open' }),
          makeTask({
            id: 't5',
            status: 'claimed',
            claimedByAgent: ' codex ',
            agent: 'other',
            leaseExpiresAt: hoursAgoIso(0.5),
          }),
        ],
        claims: [],
      },
    ]);
    const groups = result.projects[0].agentModels;
    assert.deepEqual(
      groups.map((group) => group.agent),
      ['claude', 'codex', 'unassigned'],
    );
    assert.deepEqual(groups[0], {
      agent: 'claude',
      total: 2,
      open: 0,
      claimed: 0,
      expiredLeases: 0,
      completed: 1,
      failed: 1,
      deferred: 0,
      hold: 0,
      completionRatePct: 50,
    });
    assert.deepEqual(groups[1], {
      agent: 'codex',
      total: 2,
      open: 1,
      claimed: 1,
      expiredLeases: 1,
      completed: 0,
      failed: 0,
      deferred: 0,
      hold: 0,
      completionRatePct: 0,
    });
    assert.deepEqual(groups[2], {
      agent: 'unassigned',
      total: 1,
      open: 1,
      claimed: 0,
      expiredLeases: 0,
      completed: 0,
      failed: 0,
      deferred: 0,
      hold: 0,
      completionRatePct: 0,
    });
  });

  test('merges and re-sorts agent groups across projects in overall metrics', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({ id: 'a', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 'b', status: 'failed', claimedByAgent: 'codex' }),
          makeTask({ id: 'c', status: 'open', claimedByAgent: 'codex' }),
        ],
        claims: [],
      },
      {
        projectId: 'p2',
        tasks: [
          makeTask({ id: 'd', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 'e', status: 'open', claimedByAgent: 'claude' }),
          makeTask({ id: 'f', status: 'completed', claimedByAgent: 'codex' }),
        ],
        claims: [],
      },
    ]);
    assert.deepEqual(result.overall.agentModels, [
      {
        agent: 'claude',
        total: 3,
        open: 1,
        claimed: 0,
        expiredLeases: 0,
        completed: 2,
        failed: 0,
        deferred: 0,
        hold: 0,
        completionRatePct: 66.67,
      },
      {
        agent: 'codex',
        total: 3,
        open: 1,
        claimed: 0,
        expiredLeases: 0,
        completed: 1,
        failed: 1,
        deferred: 0,
        hold: 0,
        completionRatePct: 33.33,
      },
    ]);
  });

  test('merges deferred and hold counts across projects for the same agent', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({ id: 'a', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 'b', status: 'deferred', claimedByAgent: 'claude' }),
          makeTask({ id: 'c', status: 'hold', claimedByAgent: 'claude' }),
        ],
        claims: [],
      },
      {
        projectId: 'p2',
        tasks: [
          makeTask({ id: 'd', status: 'open', claimedByAgent: 'claude' }),
          makeTask({ id: 'e', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 'f', status: 'deferred', claimedByAgent: 'codex' }),
        ],
        claims: [],
      },
    ]);
    assert.deepEqual(result.projects[0].agentModels, [
      {
        agent: 'claude',
        total: 3,
        open: 0,
        claimed: 0,
        expiredLeases: 0,
        completed: 1,
        failed: 0,
        deferred: 1,
        hold: 1,
        completionRatePct: 100,
      },
    ]);
    assert.deepEqual(result.projects[1].agentModels, [
      {
        agent: 'claude',
        total: 2,
        open: 1,
        claimed: 0,
        expiredLeases: 0,
        completed: 1,
        failed: 0,
        deferred: 0,
        hold: 0,
        completionRatePct: 50,
      },
      {
        agent: 'codex',
        total: 1,
        open: 0,
        claimed: 0,
        expiredLeases: 0,
        completed: 0,
        failed: 0,
        deferred: 1,
        hold: 0,
        completionRatePct: 0,
      },
    ]);
    assert.deepEqual(result.overall.agentModels, [
      {
        agent: 'claude',
        total: 5,
        open: 1,
        claimed: 0,
        expiredLeases: 0,
        completed: 2,
        failed: 0,
        deferred: 1,
        hold: 1,
        completionRatePct: 66.67,
      },
      {
        agent: 'codex',
        total: 1,
        open: 0,
        claimed: 0,
        expiredLeases: 0,
        completed: 0,
        failed: 0,
        deferred: 1,
        hold: 0,
        completionRatePct: 0,
      },
    ]);
  });

  test('optionally uses task.agent when claimedByAgent is empty', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({ id: 'a', status: 'open', claimedByAgent: '   ', agent: 'codex' }),
          makeTask({ id: 'b', status: 'open', claimedByAgent: null, agent: 'codex' }),
        ],
        claims: [],
      },
    ]);
    assert.equal(result.projects[0].agentModels.length, 1);
    assert.equal(result.projects[0].agentModels[0].agent, 'codex');
    assert.equal(result.projects[0].agentModels[0].total, 2);
  });
});

// ---------------------------------------------------------------------------
// File claims and overlaps
// ---------------------------------------------------------------------------

describe('computeParallelMetrics: file claims and conflicts', () => {
  test('counts active/expired claims and overlapping active files', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [],
        claims: [
          makeClaim({
            claimId: 'c1',
            nodeId: 'node-1',
            agentId: 'claude',
            branch: 'feat/a',
            expiresAt: hoursFromNowIso(1),
            files: ['src/shared.ts', 'src/a.ts'],
          }),
          makeClaim({
            claimId: 'c2',
            nodeId: 'node-2',
            agentId: 'codex',
            branch: 'feat/b',
            expiresAt: hoursFromNowIso(2),
            files: ['src/shared.ts', 'src/b.ts', 'src/shared.ts'],
          }),
          makeClaim({
            claimId: 'c3',
            expiresAt: hoursAgoIso(1),
            files: ['src/shared.ts'],
          }),
          makeClaim({
            claimId: 'c4',
            expiresAt: null,
            files: ['src/shared.ts'],
          }),
          makeClaim({
            claimId: 'c5',
            status: 'released',
            expiresAt: hoursFromNowIso(1),
            files: ['src/shared.ts'],
          }),
        ],
      },
    ]);
    const claims = result.projects[0].claims;
    assert.equal(claims.checked, true);
    assert.equal(claims.total, 5);
    assert.equal(claims.active, 2);
    assert.equal(claims.expired, 2);
    assert.equal(claims.conflictFiles, 1);
    assert.equal(claims.conflictPairs, 1);
    assert.equal(claims.conflictingClaims, 2);
    assert.deepEqual(claims.conflicts, [
      {
        file: 'src/shared.ts',
        claimCount: 2,
        claims: [
          { claimId: 'c1', nodeId: 'node-1', agentId: 'claude', branch: 'feat/a' },
          { claimId: 'c2', nodeId: 'node-2', agentId: 'codex', branch: 'feat/b' },
        ],
      },
    ]);
    const { conflicts: overallConflicts, ...overallFields } = result.overall.claims;
    const { conflicts: projectConflicts, ...projectFields } = claims;
    assert.deepEqual(overallFields, projectFields);
    assert.deepEqual(overallConflicts, [{ projectId: 'p1', ...projectConflicts[0] }]);
  });

  test('counts pairwise overlaps for three claimants and multiple files', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [],
        claims: [
          makeClaim({ claimId: 'c1', files: ['src/x.ts', 'src/y.ts'] }),
          makeClaim({ claimId: 'c2', files: ['src/x.ts', 'src/y.ts'] }),
          makeClaim({ claimId: 'c3', files: ['src/x.ts'] }),
        ],
      },
    ]);
    const claims = result.projects[0].claims;
    assert.equal(claims.conflictFiles, 2);
    assert.equal(claims.conflictPairs, 4);
    assert.equal(claims.conflictingClaims, 3);
    assert.deepEqual(
      claims.conflicts.map((conflict) => [conflict.file, conflict.claimCount]),
      [
        ['src/x.ts', 3],
        ['src/y.ts', 2],
      ],
    );
  });

  test('does not report overlaps across different projects or inactive claims', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [],
        claims: [makeClaim({ claimId: 'p1-c1', files: ['src/shared.ts'] })],
      },
      {
        projectId: 'p2',
        tasks: [],
        claims: [makeClaim({ claimId: 'p2-c1', files: ['src/shared.ts'] })],
      },
    ]);
    assert.equal(result.projects[0].claims.conflictFiles, 0);
    assert.equal(result.projects[1].claims.conflictFiles, 0);
    assert.equal(result.overall.claims.active, 2);
    assert.equal(result.overall.claims.conflictFiles, 0);
    assert.equal(result.overall.claims.conflicts.length, 0);
  });

  test('aggregates per-project conflicts with projectId and handles unavailable claims', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [],
        claims: [
          makeClaim({ claimId: 'c1', files: ['src/shared.ts'] }),
          makeClaim({ claimId: 'c2', files: ['src/shared.ts'] }),
        ],
      },
      {
        projectId: 'p2',
        tasks: [],
      },
    ]);
    assert.equal(result.projects[1].claims.checked, false);
    assert.equal(result.projects[1].claims.conflicts.length, 0);
    assert.equal(result.overall.claims.checked, true);
    assert.equal(result.overall.claims.conflictFiles, 1);
    assert.equal(result.overall.claims.conflictPairs, 1);
    assert.deepEqual(result.overall.claims.conflicts, [
      {
        projectId: 'p1',
        file: 'src/shared.ts',
        claimCount: 2,
        claims: [
          { claimId: 'c1', nodeId: 'node-1', agentId: 'agent-1', branch: 'feat/x' },
          { claimId: 'c2', nodeId: 'node-1', agentId: 'agent-1', branch: 'feat/x' },
        ],
      },
    ]);
  });

  test('handles empty claim arrays, missing claim ids, and blank file names', () => {
    const empty = metrics([{ projectId: 'p1', tasks: [], claims: [] }]);
    assert.equal(empty.projects[0].claims.checked, true);
    assert.equal(empty.projects[0].claims.total, 0);
    assert.equal(empty.overall.claims.checked, true);

    const weird = metrics([
      {
        projectId: 'p1',
        tasks: [],
        claims: [
          { files: ['  ', 'src/a.ts', 'src/a.ts'], expiresAt: hoursFromNowIso(1) },
          { claimId: 'c2', files: ['src/a.ts'], expiresAt: hoursFromNowIso(1) },
        ],
      },
    ]);
    const claims = weird.projects[0].claims;
    assert.equal(claims.active, 2);
    assert.equal(claims.conflictFiles, 1);
    assert.deepEqual(
      claims.conflicts[0].claims.map((claim) => claim.claimId),
      [null, 'c2'],
    );
  });
});

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

describe('computeParallelMetrics: node health', () => {
  test('classifies active, stale, and revoked nodes', () => {
    const result = metrics([
      {
        projectId: 'p1',
        tasks: [],
        claims: [],
        nodes: [
          makeNode({ nodeId: 'fresh', lastSeenAt: hoursAgoIso(0.1) }),
          makeNode({ nodeId: 'edge', lastSeenAt: hoursAgoIso(0.5) }),
          makeNode({ nodeId: 'old', lastSeenAt: hoursAgoIso(1) }),
          makeNode({ nodeId: 'missing', lastSeenAt: null }),
          makeNode({ nodeId: 'bad-date', lastSeenAt: 'nope' }),
          makeNode({ nodeId: 'revoked', lastSeenAt: hoursAgoIso(0.1), revoked: true }),
        ],
      },
    ]);
    assert.deepEqual(result.nodes, {
      checked: true,
      total: 6,
      active: 2,
      stale: 3,
      revoked: 1,
    });
  });

  test('respects a custom nodeStaleHours option and default threshold', () => {
    const nodes = [
      makeNode({ nodeId: 'n1', lastSeenAt: hoursAgoIso(1) }),
      makeNode({ nodeId: 'n2', lastSeenAt: hoursAgoIso(0.1) }),
    ];
    const strict = metrics([{ projectId: 'p1', tasks: [], claims: [], nodes }]);
    assert.equal(strict.nodeStaleHours, DEFAULT_NODE_STALE_HOURS);
    assert.equal(strict.nodes.active, 1);
    assert.equal(strict.nodes.stale, 1);

    const relaxed = computeParallelMetrics(
      [{ projectId: 'p1', tasks: [], claims: [], nodes }],
      NOW_MS,
      { nodeStaleHours: 2 },
    );
    assert.equal(relaxed.nodeStaleHours, 2);
    assert.equal(relaxed.nodes.active, 2);
    assert.equal(relaxed.nodes.stale, 0);

    const invalid = computeParallelMetrics(
      [{ projectId: 'p1', tasks: [], claims: [], nodes }],
      NOW_MS,
      { nodeStaleHours: -1 },
    );
    assert.equal(invalid.nodeStaleHours, DEFAULT_NODE_STALE_HOURS);
  });

  test('dedupes shared nodes across projects and supports unavailable node list', () => {
    const shared = [
      makeNode({ nodeId: 'n1' }),
      makeNode({ nodeId: 'n1' }),
      makeNode({ nodeId: 'n2', lastSeenAt: hoursAgoIso(2) }),
    ];
    const result = computeParallelMetrics(
      {
        projects: [
          { projectId: 'p1', tasks: [], claims: [] },
          { projectId: 'p2', tasks: [], claims: [], nodes: [makeNode({ nodeId: 'n1' })] },
        ],
        nodes: shared,
      },
      NOW_MS,
    );
    assert.equal(result.nodes.checked, true);
    assert.equal(result.nodes.total, 2);
    assert.equal(result.nodes.active, 1);
    assert.equal(result.nodes.stale, 1);

    const unavailable = metrics([{ projectId: 'p1', tasks: [], claims: [] }]);
    assert.deepEqual(unavailable.nodes, {
      checked: false,
      total: 0,
      active: 0,
      stale: 0,
      revoked: 0,
    });

    const emptyChecked = computeParallelMetrics(
      { projects: [{ projectId: 'p1', tasks: [], claims: [] }], nodes: [] },
      NOW_MS,
    );
    assert.deepEqual(emptyChecked.nodes, {
      checked: true,
      total: 0,
      active: 0,
      stale: 0,
      revoked: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function reportFixture() {
  const nodes = [
    makeNode({ nodeId: 'node-1', lastSeenAt: hoursAgoIso(0.1) }),
    makeNode({ nodeId: 'node-2', lastSeenAt: hoursAgoIso(2) }),
    makeNode({ nodeId: 'node-3', revoked: true }),
  ];
  return metrics({
    projects: [
      {
        projectId: 'p1',
        projectName: 'Alpha',
        tasks: [
          makeTask({
            id: 't1',
            status: 'claimed',
            leaseExpiresAt: hoursAgoIso(1),
            claimedByAgent: 'claude',
          }),
          makeTask({
            id: 't2',
            status: 'claimed',
            leaseExpiresAt: hoursFromNowIso(1),
            claimedByAgent: 'codex',
          }),
          makeTask({
            id: 't3',
            status: 'completed',
            claimedAt: iso(NOW_MS - 1000),
            completedAt: iso(NOW_MS),
            claimedByAgent: 'claude',
          }),
          makeTask({ id: 't4', status: 'failed', claimedByAgent: 'claude' }),
        ],
        claims: [
          makeClaim({ claimId: 'c1', files: ['src/shared.ts'] }),
          makeClaim({ claimId: 'c2', files: ['src/shared.ts'] }),
        ],
      },
      {
        projectId: 'p2',
        projectName: 'Beta',
        tasks: [
          makeTask({ id: 't5', status: 'open', claimedByAgent: 'codex' }),
          makeTask({ id: 't6', status: 'completed' }),
        ],
        // claims intentionally omitted -> unavailable for this project
      },
    ],
    nodes,
  });
}

describe('formatTextReport', () => {
  test('renders header, nodes, per-project metrics, conflicts, agent breakdown, and overall', () => {
    const text = formatTextReport(reportFixture());
    assert.match(text, /^LAN parallelism metrics — 2 project\(s\), node-stale threshold 0\.5h/);
    assert.match(text, /Nodes: 1 active, 1 stale, 1 revoked \(total 3\)/);
    assert.match(text, /Project p1 \(Alpha\)/);
    assert.match(
      text,
      /throughput: 4 task\(s\): open 0, claimed 2 \(expired leases 1\), completed 1, failed 1, deferred 0, hold 0; completion 25%/,
    );
    assert.match(text, /task durations: 1 sample\(s\): min 1s, median 1s, p95 1s, max 1s/);
    assert.match(
      text,
      /2 active claim\(s\) \(0 expired\), conflicts: 1 file\(s\), 1 pair\(s\), 2 claim\(s\)/,
    );
    assert.match(text, /src\/shared\.ts \(2 claims\): c1, c2/);
    assert.match(text, /agent\/models:/);
    assert.match(text, /claude: 3 task\(s\): open 0, claimed 1/);
    assert.match(text, /codex: 1 task\(s\): open 0, claimed 1/);
    assert.match(text, /Project p2 \(Beta\)/);
    assert.match(text, /file claims: not available on this coordinator/);
    assert.match(text, /task durations: no completed task duration samples/);
    assert.match(text, /Overall:/);
    assert.match(
      text,
      /throughput: 6 task\(s\): open 1, claimed 2 \(expired leases 1\), completed 2, failed 1, deferred 0, hold 0; completion 33\.33%/,
    );
    assert.match(text, /codex: 2 task\(s\): open 1, claimed 1/);
  });

  test('shows deferred and hold counts in text throughput and agent lines', () => {
    const report = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({ id: 't-open', status: 'open', claimedByAgent: 'claude' }),
          makeTask({ id: 't-completed', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 't-deferred', status: 'deferred', claimedByAgent: 'claude' }),
          makeTask({ id: 't-hold-1', status: 'hold', claimedByAgent: 'claude' }),
          makeTask({ id: 't-hold-2', status: 'hold', claimedByAgent: 'claude' }),
        ],
        claims: [],
      },
    ]);
    const text = formatTextReport(report);
    assert.match(
      text,
      /throughput: 5 task\(s\): open 1, claimed 0 \(expired leases 0\), completed 1, failed 0, deferred 1, hold 2; completion 50%/,
    );
    assert.match(
      text,
      /claude: 5 task\(s\): open 1, claimed 0 \(expired leases 0\), completed 1, failed 0, deferred 1, hold 2; completion 50%/,
    );
  });

  test('reports unavailable nodes and empty projects', () => {
    const empty = computeParallelMetrics([], NOW_MS);
    const text = formatTextReport(empty);
    assert.match(text, /Nodes: unavailable \(node health skipped\)/);
    assert.match(text, /No projects on this coordinator\./);
    assert.match(text, /throughput: 0 task\(s\)/);
    assert.match(text, /no completed task duration samples/);
  });

  test('sanitizes terminal control sequences from server-controlled labels', () => {
    const report = metrics([
      {
        projectId: 'p\x1b[31m1',
        projectName: 'Evil\nName',
        tasks: [makeTask({ id: 't1', status: 'open', claimedByAgent: 'a\x1b]0;title\x07b' })],
        claims: [
          makeClaim({ claimId: 'c\x1b[31m1', files: ['src/\x1b[2Jbad.ts'] }),
          makeClaim({ claimId: 'c2', files: ['src/\x1b[2Jbad.ts'] }),
        ],
      },
    ]);
    // Avoid the ESC branch itself; just ensure no raw ESC/control bytes leak.
    const text = formatTextReport(report);
    assert.equal(text.includes('\x1b'), false);
    assert.match(text, /Evil Name/);
  });
});

describe('formatMarkdownReport', () => {
  test('renders Markdown tables for nodes, throughput, durations, claims, and agent models', () => {
    const markdown = formatMarkdownReport(reportFixture());
    assert.match(markdown, /^# LAN parallelism metrics\n/);
    assert.match(
      markdown,
      /Generated 2026-12-28T12:00:00\.000Z · 2 project\(s\) · node-stale threshold 0\.5h/,
    );
    assert.match(markdown, /## Nodes\n\n\| Total \| Active \| Stale \| Revoked \|/);
    assert.match(markdown, /\| 3 \| 1 \| 1 \| 1 \|/);
    assert.match(
      markdown,
      /\| Scope \| Total \| Open \| Claimed \| Expired leases \| Completed \| Failed \| Deferred \| Hold \| Completion rate \|/,
    );
    assert.match(markdown, /\| `p1` \(Alpha\) \| 4 \| 0 \| 2 \| 1 \| 1 \| 1 \| 0 \| 0 \| 25% \|/);
    assert.match(
      markdown,
      /\| \*\*Overall\*\* \| 6 \| 1 \| 2 \| 1 \| 2 \| 1 \| 0 \| 0 \| 33\.33% \|/,
    );
    assert.match(
      markdown,
      /\| Scope \| Samples \| Min \(s\) \| Median \(s\) \| P95 \(s\) \| Max \(s\) \|/,
    );
    assert.match(markdown, /\| `p1` \(Alpha\) \| 1 \| 1 \| 1 \| 1 \| 1 \|/);
    assert.match(markdown, /\| `p2` \(Beta\) \| 2 \| 1 \| 0 \| 0 \| 1 \| 0 \| 0 \| 0 \| 50% \|/);
    assert.match(
      markdown,
      /\| Scope \| Claims API \| Active claims \| Expired claims \| Conflict files \| Conflict pairs \| Conflicting claims \|/,
    );
    assert.match(markdown, /\| `p1` \(Alpha\) \| available \| 2 \| 0 \| 1 \| 1 \| 2 \|/);
    assert.match(markdown, /\| `p2` \(Beta\) \| unavailable \| 0 \| 0 \| 0 \| 0 \| 0 \|/);
    assert.match(markdown, /### Claim conflicts/);
    assert.match(markdown, /- `p1` \(Alpha\): `src\/shared\.ts` \(2 claims: `c1`, `c2`\)/);
    assert.match(
      markdown,
      /\| Scope \| Agent\/model \| Total \| Open \| Claimed \| Expired leases \| Completed \| Failed \| Deferred \| Hold \| Completion rate \|/,
    );
    assert.match(
      markdown,
      /\| `p1` \(Alpha\) \| `claude` \| 3 \| 0 \| 1 \| 1 \| 1 \| 1 \| 0 \| 0 \| 33\.33% \|/,
    );
    assert.match(
      markdown,
      /\| \*\*Overall\*\* \| `codex` \| 2 \| 1 \| 1 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0% \|/,
    );
  });

  test('shows deferred and hold counts with matching markdown column counts', () => {
    const report = metrics([
      {
        projectId: 'p1',
        tasks: [
          makeTask({ id: 't-open', status: 'open', claimedByAgent: 'claude' }),
          makeTask({ id: 't-completed', status: 'completed', claimedByAgent: 'claude' }),
          makeTask({ id: 't-deferred', status: 'deferred', claimedByAgent: 'claude' }),
          makeTask({ id: 't-hold-1', status: 'hold', claimedByAgent: 'claude' }),
          makeTask({ id: 't-hold-2', status: 'hold', claimedByAgent: 'claude' }),
        ],
        claims: [],
      },
    ]);
    const markdown = formatMarkdownReport(report);
    assert.match(
      markdown,
      /\| Scope \| Total \| Open \| Claimed \| Expired leases \| Completed \| Failed \| Deferred \| Hold \| Completion rate \|/,
    );
    assert.match(markdown, /\| `p1` \| 5 \| 1 \| 0 \| 0 \| 1 \| 0 \| 1 \| 2 \| 50% \|/);
    assert.match(markdown, /\| \*\*Overall\*\* \| 5 \| 1 \| 0 \| 0 \| 1 \| 0 \| 1 \| 2 \| 50% \|/);
    assert.match(
      markdown,
      /\| Scope \| Agent\/model \| Total \| Open \| Claimed \| Expired leases \| Completed \| Failed \| Deferred \| Hold \| Completion rate \|/,
    );
    assert.match(markdown, /\| `p1` \| `claude` \| 5 \| 1 \| 0 \| 0 \| 1 \| 0 \| 1 \| 2 \| 50% \|/);
    assert.match(
      markdown,
      /\| \*\*Overall\*\* \| `claude` \| 5 \| 1 \| 0 \| 0 \| 1 \| 0 \| 1 \| 2 \| 50% \|/,
    );
    const lines = markdown.split('\n');
    const assertTableColumnCountsMatch = (headerMarker) => {
      const headerIndex = lines.findIndex((line) => line.includes(headerMarker));
      assert.notEqual(headerIndex, -1, headerMarker);
      const tableLines = [];
      for (let index = headerIndex; index < lines.length; index += 1) {
        const line = lines[index];
        if (line === undefined || !line.startsWith('|')) {
          break;
        }
        tableLines.push(line);
      }
      assert.ok(tableLines.length >= 3);
      const counts = tableLines.map((line) => line.split('|').length);
      assert.ok(
        counts.every((count) => count === counts[0]),
        `${headerMarker}: ${counts.join(',')}`,
      );
    };
    assertTableColumnCountsMatch('| Scope | Total | Open |');
    assertTableColumnCountsMatch('| Scope | Agent/model |');
  });

  test('renders unavailable nodes, missing durations, escaping, and empty breakdowns', () => {
    const empty = computeParallelMetrics([], NOW_MS);
    const emptyMarkdown = formatMarkdownReport(empty);
    assert.match(emptyMarkdown, /_Node list unavailable on this coordinator\._/);
    assert.match(
      emptyMarkdown,
      /\| \*\*Overall\*\* \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0% \|/,
    );
    assert.match(emptyMarkdown, /\| \*\*Overall\*\* \| 0 \| — \| — \| — \| — \|/);
    assert.match(emptyMarkdown, /\| — \| — \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0% \|/);

    const escaping = metrics([
      {
        projectId: 'p|1',
        projectName: 'Bad | `name`',
        tasks: [makeTask({ id: 't1', status: 'open', claimedByAgent: 'co|de' })],
        claims: [
          makeClaim({ claimId: 'c`1', files: ['src/a|b.ts'] }),
          makeClaim({ claimId: 'c2', files: ['src/a|b.ts'] }),
        ],
      },
    ]);
    const markdown = formatMarkdownReport(escaping);
    assert.match(markdown, /\| `p\\\|1` \(Bad \\\| 'name'\) \|/);
    assert.match(markdown, /`src\/a\\\|b\.ts` \(2 claims: `c'1`, `c2`\)/);
    assert.match(markdown, /`co\\\|de`/);
  });
});

// ---------------------------------------------------------------------------
// TLS certificate helpers
// ---------------------------------------------------------------------------

describe('TLS certificate helpers', () => {
  test('base64UrlToBuffer decodes unpadded base64url', () => {
    assert.deepEqual(base64UrlToBuffer('aGVsbG8'), Buffer.from('hello', 'utf8'));
    assert.deepEqual(base64UrlToBuffer('AAE_-w'), Buffer.from('AAE_-w', 'base64url'));
  });

  test('certPemToDer and derToCertPem round-trip DER bytes', () => {
    const der = Buffer.from([0x30, 0x03, 0x02, 0x01, 0x2a]);
    const pem = derToCertPem(der);
    assert.match(pem, /^-----BEGIN CERTIFICATE-----\n/);
    assert.match(pem, /\n-----END CERTIFICATE-----$/);
    assert.deepEqual(certPemToDer(pem), der);
    assert.deepEqual(certPemToDer(pem.replace(/\n/g, '\r\n')), der);
  });

  test('computeCertFingerprintSha256 is sha256 over the DER bytes', () => {
    const der = Buffer.from('intentmeans-parallel-metrics-test', 'utf8');
    const fingerprint = computeCertFingerprintSha256(derToCertPem(der));
    assert.match(fingerprint, /^sha256:[0-9a-f]{64}$/);
    assert.equal(fingerprint, `sha256:${createHash('sha256').update(der).digest('hex')}`);
  });
});

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

describe('parseParallelMetricsArgs', () => {
  test('defaults: all projects, text format, no TLS or connection overrides', () => {
    const parsed = parseParallelMetricsArgs([]);
    assert.deepEqual(parsed, {
      config: undefined,
      server: undefined,
      tlsCert: undefined,
      tlsPin: undefined,
      format: 'text',
      projects: [],
      json: false,
      help: false,
    });
  });

  test('parses space-separated and inline = values', () => {
    const parsed = parseParallelMetricsArgs([
      '--config',
      '/tmp/cfg.json',
      '--server=https://coord.local:4443',
      '--tls-cert=abc_def',
      '--tls-pin',
      'sha256:abcdef',
      '--format=markdown',
      '--project=Alpha',
    ]);
    assert.deepEqual(parsed, {
      config: '/tmp/cfg.json',
      server: 'https://coord.local:4443',
      tlsCert: 'abc_def',
      tlsPin: 'sha256:abcdef',
      format: 'markdown',
      projects: ['Alpha'],
      json: false,
      help: false,
    });
  });

  test('supports md alias, json uppercase, and --json shorthand', () => {
    assert.equal(parseParallelMetricsArgs(['--format', 'md']).format, 'markdown');
    assert.equal(parseParallelMetricsArgs(['--format', 'JSON']).format, 'json');
    assert.equal(parseParallelMetricsArgs(['--format', 'markdown']).json, false);
    assert.deepEqual(
      {
        format: parseParallelMetricsArgs(['--json']).format,
        json: parseParallelMetricsArgs(['--json']).json,
      },
      { format: 'json', json: true },
    );
    assert.equal(parseParallelMetricsArgs(['--json=true']).format, 'json');
    assert.equal(parseParallelMetricsArgs(['--json=false']).format, 'text');
  });

  test('--format takes precedence over --json', () => {
    const text = parseParallelMetricsArgs(['--json', '--format', 'text']);
    assert.equal(text.format, 'text');
    assert.equal(text.json, false);
    const markdown = parseParallelMetricsArgs(['--json', '--format', 'markdown']);
    assert.equal(markdown.format, 'markdown');
    assert.equal(markdown.json, false);
  });

  test('collects repeatable and comma-separated --project filters', () => {
    assert.deepEqual(parseParallelMetricsArgs(['--project', 'p1,p2', '--project', 'p3']).projects, [
      'p1',
      'p2',
      'p3',
    ]);
    assert.deepEqual(
      parseParallelMetricsArgs(['--project=Alpha, p2,', '--project', 'p2']).projects,
      ['Alpha', 'p2', 'p2'],
    );
    assert.deepEqual(parseParallelMetricsArgs(['--project', 'ALL']).projects, []);
  });

  test('parses help flags', () => {
    assert.equal(parseParallelMetricsArgs(['--help']).help, true);
    assert.equal(parseParallelMetricsArgs(['-h']).help, true);
  });

  test('rejects unknown options, positional arguments, and bad values', () => {
    assert.throws(() => parseParallelMetricsArgs(['--bogus']), /Unknown option: --bogus/);
    assert.throws(() => parseParallelMetricsArgs(['file.txt']), /Unexpected argument: file\.txt/);
    assert.throws(() => parseParallelMetricsArgs(['--']), /Unexpected argument: --/);
    assert.throws(() => parseParallelMetricsArgs(['--format']), /Missing value for --format/);
    assert.throws(() => parseParallelMetricsArgs(['--format', 'yaml']), /Invalid --format/);
    assert.throws(() => parseParallelMetricsArgs(['--json=maybe']), /does not take a value/);
    assert.throws(() => parseParallelMetricsArgs(['--project']), /Missing value for --project/);
    assert.throws(
      () => parseParallelMetricsArgs(['--project', '--format', 'json']),
      /Missing value for --project/,
    );
    assert.throws(() => parseParallelMetricsArgs(['--project=']), /Missing value for --project/);
    assert.throws(
      () => parseParallelMetricsArgs(['--project', ' , ']),
      /Missing value for --project/,
    );
    assert.throws(
      () => parseParallelMetricsArgs(['--project', 'all', '--project', 'p1']),
      /--project "all" cannot be combined/,
    );
    assert.throws(() => parseParallelMetricsArgs(['--config']), /Missing value for --config/);
    assert.throws(() => parseParallelMetricsArgs(['--server=']), /Missing value for --server/);
    assert.throws(() => parseParallelMetricsArgs(['--tls-cert']), /Missing value for --tls-cert/);
    assert.throws(() => parseParallelMetricsArgs(['--tls-pin']), /Missing value for --tls-pin/);
  });
});

// ---------------------------------------------------------------------------
// CLI help, usage, and TLS validation
// ---------------------------------------------------------------------------

describe('CLI --help and usage errors', () => {
  test('--help prints usage and exits 0', () => {
    const run = runCli(['--help']);
    assert.equal(run.code, 0);
    assert.match(run.stdout, /Usage:/);
    assert.match(run.stdout, /parallel-metrics\.mjs/);
    assert.match(run.stdout, /--project/);
    assert.match(run.stdout, /--format/);
    assert.match(run.stdout, /--json/);
    assert.match(run.stdout, /--config/);
    assert.match(run.stdout, /--server/);
    assert.match(run.stdout, /--tls-cert/);
    assert.match(run.stdout, /--tls-pin/);
    assert.equal(run.stderr, '');
  });

  test('-h prints usage and exits 0', () => {
    const run = runCli(['-h']);
    assert.equal(run.code, 0);
    assert.match(run.stdout, /Usage:/);
  });

  test('usage errors exit 2 without making requests', () => {
    for (const [args, pattern] of [
      [['--bogus'], /Unknown option: --bogus/],
      [['positional'], /Unexpected argument: positional/],
      [['--format', 'yaml'], /Invalid --format/],
      [['--json=maybe'], /does not take a value/],
      [['--project', 'all', '--project', 'p1'], /--project "all" cannot be combined/],
      [['--project'], /Missing value for --project/],
      [['--config'], /Missing value for --config/],
    ]) {
      const run = runCli(args);
      assert.equal(run.code, 2, args.join(' '));
      assert.match(run.stderr, pattern);
      assert.match(run.stderr, /Usage:/);
    }
  });

  test('missing config exits 1 with a helpful message', () => {
    const run = runCli(['--config', '/nonexistent/lan-node.json']);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /Node config not found or invalid/);
  });

  test('rejects TLS pin material on plain http and fingerprint-only https', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'im-metrics-cli-'));
    try {
      const httpConfig = path.join(dir, 'http.json');
      writeFileSync(
        httpConfig,
        JSON.stringify({ serverUrl: 'http://127.0.0.1:9', token: 'test-token' }),
      );
      const der = Buffer.from('intentmeans-test-cert', 'utf8');
      const pem = derToCertPem(der);
      const httpRun = runCli(['--config', httpConfig, `--tls-cert=${pem}`]);
      assert.equal(httpRun.code, 2);
      assert.match(httpRun.stderr, /requires an https:\/\/ server URL/);

      const badPinRun = runCli(['--config', httpConfig, '--tls-pin', 'not-a-fingerprint']);
      assert.equal(badPinRun.code, 2);
      assert.match(badPinRun.stderr, /Invalid --tls-pin/);

      const httpsConfig = path.join(dir, 'https.json');
      writeFileSync(
        httpsConfig,
        JSON.stringify({ serverUrl: 'https://coord.example:4443', token: 'test-token' }),
      );
      const pinOnly = runCli(['--config', httpsConfig, '--tls-pin', `sha256:${'0'.repeat(64)}`]);
      assert.equal(pinOnly.code, 2);
      assert.match(pinOnly.stderr, /only a TLS fingerprint is not sufficient/);

      const compactCert = der.toString('base64url');
      const mismatch = runCli([
        '--config',
        httpsConfig,
        '--tls-cert',
        compactCert,
        '--tls-pin',
        `sha256:${'0'.repeat(64)}`,
      ]);
      assert.equal(mismatch.code, 2);
      assert.match(mismatch.stderr, /TLS certificate fingerprint mismatch/);

      const invalidUrl = runCli(['--config', httpConfig, '--server', 'not a url']);
      assert.equal(invalidUrl.code, 2);
      assert.match(invalidUrl.stderr, /Invalid --server URL/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// CLI end-to-end against a fake LAN coordinator (read-only GET routes)
// ---------------------------------------------------------------------------

async function withFakeCoordinator(routes, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({
      method: req.method ?? '',
      path: url.pathname,
      auth: req.headers.authorization ?? null,
    });
    const respond = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const route = routes[url.pathname];
    if (route === undefined) {
      respond(404, { error: 'NOT_FOUND', message: `Route not found: ${url.pathname}` });
      return;
    }
    if (isPlainObject(route) && typeof route.__status === 'number') {
      respond(route.__status, route.body ?? {});
      return;
    }
    respond(200, route);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dir = mkdtempSync(path.join(tmpdir(), 'im-parallel-metrics-cli-'));
  const configPath = path.join(dir, 'lan-node.json');
  writeFileSync(
    configPath,
    JSON.stringify({ serverUrl: `http://127.0.0.1:${port}`, token: 'test-token' }),
  );
  try {
    return await run({ configPath, requests });
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fakeTask(projectId, id, overrides = {}) {
  return {
    id,
    taskId: id,
    projectId,
    title: `Task ${id}`,
    description: null,
    status: 'open',
    resultSummary: null,
    claimedAt: null,
    completedAt: null,
    leaseMs: null,
    leaseExpiresAt: null,
    claimedByAgent: null,
    agent: null,
    assignedAgent: null,
    assignedNodeId: null,
    stale: false,
    updatedAt: '2026-12-20T12:00:00.000Z',
    createdAt: '2026-12-20T12:00:00.000Z',
    ...overrides,
  };
}

function fakeCoordinatorRoutes() {
  const baseNow = Date.now();
  const liveIso = (offsetHours) => new Date(baseNow + offsetHours * HOUR_MS).toISOString();
  return {
    '/api/lan/projects': {
      projects: [
        { id: 'p1', name: 'Alpha' },
        { id: 'p2', name: 'Beta' },
      ],
    },
    '/api/lan/nodes': {
      nodes: [
        {
          nodeId: 'n-active',
          id: 'n-active',
          name: 'active-node',
          lastSeenAt: liveIso(-0.1),
          revoked: false,
        },
        {
          nodeId: 'n-stale',
          id: 'n-stale',
          name: 'stale-node',
          lastSeenAt: liveIso(-2),
          revoked: false,
        },
        {
          nodeId: 'n-revoked',
          id: 'n-revoked',
          name: 'revoked-node',
          lastSeenAt: liveIso(-0.1),
          revoked: true,
        },
      ],
    },
    '/api/lan/projects/p1/tasks': {
      tasks: [
        fakeTask('p1', 't-open', { claimedByAgent: 'claude' }),
        fakeTask('p1', 't-claimed', {
          status: 'claimed',
          claimedAt: liveIso(-0.2),
          leaseMs: 3_600_000,
          leaseExpiresAt: liveIso(1),
          claimedByAgent: 'claude',
        }),
        fakeTask('p1', 't-expired', {
          status: 'claimed',
          claimedAt: liveIso(-1),
          leaseMs: 1_800_000,
          leaseExpiresAt: liveIso(-0.5),
          claimedByAgent: 'codex',
        }),
        fakeTask('p1', 't-done', {
          status: 'completed',
          claimedAt: liveIso(-2),
          completedAt: liveIso(-1),
          claimedByAgent: 'claude',
        }),
        fakeTask('p1', 't-done2', {
          status: 'completed',
          agent: 'codex',
          claimedAt: liveIso(-1),
          completedAt: liveIso(-0.5),
        }),
        fakeTask('p1', 't-fail', { status: 'failed', claimedByAgent: 'codex' }),
      ],
    },
    '/api/lan/projects/p1/claims': {
      claims: [
        {
          id: 'c1',
          claimId: 'c1',
          projectId: 'p1',
          nodeId: 'n-active',
          agentId: 'claude',
          branch: 'feat/a',
          files: ['src/shared.ts', 'src/a.ts'],
          status: 'active',
          expiresAt: liveIso(1),
        },
        {
          id: 'c2',
          claimId: 'c2',
          projectId: 'p1',
          nodeId: 'n-stale',
          agentId: 'codex',
          branch: 'feat/b',
          files: ['src/shared.ts', 'src/b.ts'],
          status: 'active',
          expiresAt: liveIso(2),
        },
        {
          id: 'c3',
          claimId: 'c3',
          projectId: 'p1',
          nodeId: 'n-active',
          agentId: 'claude',
          branch: 'feat/c',
          files: ['src/shared.ts'],
          status: 'active',
          expiresAt: liveIso(-1),
        },
      ],
    },
    '/api/lan/projects/p2/tasks': {
      tasks: [
        fakeTask('p2', 't2-open', { assignedAgent: 'claude' }),
        fakeTask('p2', 't2-done', {
          status: 'completed',
          claimedAt: liveIso(-0.2),
          completedAt: liveIso(-0.1),
          claimedByAgent: 'claude',
        }),
      ],
    },
    '/api/lan/projects/p2/claims': { claims: [] },
  };
}

describe('CLI metrics against a fake coordinator', () => {
  test('markdown output renders tables, conflicts, and agent breakdown with GET-only requests', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath, requests }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'markdown']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      assert.match(run.stdout, /^# LAN parallelism metrics\n/);
      assert.match(run.stdout, /\| Total \| Active \| Stale \| Revoked \|/);
      assert.match(run.stdout, /\| 3 \| 1 \| 1 \| 1 \|/);
      assert.match(
        run.stdout,
        /\| `p1` \(Alpha\) \| 6 \| 1 \| 2 \| 1 \| 2 \| 1 \| 0 \| 0 \| 33\.33% \|/,
      );
      assert.match(
        run.stdout,
        /\| `p2` \(Beta\) \| 2 \| 1 \| 0 \| 0 \| 1 \| 0 \| 0 \| 0 \| 50% \|/,
      );
      assert.match(
        run.stdout,
        /\| \*\*Overall\*\* \| 8 \| 2 \| 2 \| 1 \| 3 \| 1 \| 0 \| 0 \| 37\.5% \|/,
      );
      assert.match(run.stdout, /\| `p1` \(Alpha\) \| 2 \| 1800 \| 2700 \| 3600 \| 3600 \|/);
      assert.match(run.stdout, /\| `p2` \(Beta\) \| 1 \| 360 \| 360 \| 360 \| 360 \|/);
      assert.match(run.stdout, /\| \*\*Overall\*\* \| 3 \| 360 \| 1800 \| 3600 \| 3600 \|/);
      assert.match(run.stdout, /\| `p1` \(Alpha\) \| available \| 2 \| 1 \| 1 \| 1 \| 2 \|/);
      assert.match(run.stdout, /\| `p2` \(Beta\) \| available \| 0 \| 0 \| 0 \| 0 \| 0 \|/);
      assert.match(run.stdout, /- `p1` \(Alpha\): `src\/shared\.ts` \(2 claims: `c1`, `c2`\)/);
      assert.match(
        run.stdout,
        /\| \*\*Overall\*\* \| `claude` \| 5 \| 2 \| 1 \| 0 \| 2 \| 0 \| 0 \| 0 \| 40% \|/,
      );
      assert.match(
        run.stdout,
        /\| \*\*Overall\*\* \| `codex` \| 3 \| 0 \| 1 \| 1 \| 1 \| 1 \| 0 \| 0 \| 33\.33% \|/,
      );
      assert.ok(requests.length > 0);
      assert.ok(requests.every((request) => request.method === 'GET'));
      assert.ok(requests.every((request) => request.auth === 'Bearer test-token'));
      const paths = requests.map((request) => request.path).sort();
      assert.deepEqual(paths, [
        '/api/lan/nodes',
        '/api/lan/projects',
        '/api/lan/projects/p1/claims',
        '/api/lan/projects/p1/tasks',
        '/api/lan/projects/p2/claims',
        '/api/lan/projects/p2/tasks',
      ]);
    });
  });

  test('--format json returns full structured metrics', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'json']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      const report = JSON.parse(run.stdout);
      assert.equal(report.projectCount, 2);
      assert.equal(report.nodeStaleHours, 0.5);
      assert.match(report.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.deepEqual(report.nodes, {
        checked: true,
        total: 3,
        active: 1,
        stale: 1,
        revoked: 1,
      });
      const p1 = report.projects.find((project) => project.projectId === 'p1');
      assert.equal(p1.projectName, 'Alpha');
      assert.deepEqual(p1.throughput, {
        total: 6,
        open: 1,
        claimed: 2,
        expiredLeases: 1,
        completed: 2,
        failed: 1,
        deferred: 0,
        hold: 0,
        completionRatePct: 33.33,
      });
      assert.deepEqual(p1.durations, {
        count: 2,
        minSeconds: 1800,
        medianSeconds: 2700,
        p95Seconds: 3600,
        maxSeconds: 3600,
      });
      assert.equal(p1.claims.checked, true);
      assert.equal(p1.claims.active, 2);
      assert.equal(p1.claims.expired, 1);
      assert.equal(p1.claims.conflictFiles, 1);
      assert.equal(p1.claims.conflictPairs, 1);
      assert.equal(p1.claims.conflictingClaims, 2);
      assert.deepEqual(
        p1.claims.conflicts[0].claims.map((claim) => claim.claimId),
        ['c1', 'c2'],
      );
      const p2 = report.projects.find((project) => project.projectId === 'p2');
      assert.equal(p2.projectName, 'Beta');
      assert.equal(p2.throughput.total, 2);
      assert.equal(p2.durations.minSeconds, 360);
      assert.equal(p2.claims.checked, true);
      assert.deepEqual(report.overall.throughput, {
        total: 8,
        open: 2,
        claimed: 2,
        expiredLeases: 1,
        completed: 3,
        failed: 1,
        deferred: 0,
        hold: 0,
        completionRatePct: 37.5,
      });
      assert.deepEqual(report.overall.durations, {
        count: 3,
        minSeconds: 360,
        medianSeconds: 1800,
        p95Seconds: 3600,
        maxSeconds: 3600,
      });
      assert.equal(report.overall.claims.active, 2);
      assert.equal(report.overall.claims.conflicts.length, 1);
      assert.equal(report.overall.claims.conflicts[0].projectId, 'p1');
      assert.deepEqual(
        report.overall.agentModels.map((group) => [group.agent, group.total, group.completed]),
        [
          ['claude', 5, 2],
          ['codex', 3, 1],
        ],
      );
    });
  });

  test('text format is the default and reports per-project plus overall metrics', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath]);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      assert.match(run.stdout, /^LAN parallelism metrics — 2 project\(s\)/);
      assert.match(run.stdout, /Nodes: 1 active, 1 stale, 1 revoked \(total 3\)/);
      assert.match(run.stdout, /Project p1 \(Alpha\)/);
      assert.match(
        run.stdout,
        /throughput: 6 task\(s\): open 1, claimed 2 \(expired leases 1\), completed 2, failed 1, deferred 0, hold 0; completion 33\.33%/,
      );
      assert.match(
        run.stdout,
        /task durations: 2 sample\(s\): min 1800s, median 2700s, p95 3600s, max 3600s/,
      );
      assert.match(run.stdout, /src\/shared\.ts \(2 claims\): c1, c2/);
      assert.match(run.stdout, /Project p2 \(Beta\)/);
      assert.match(run.stdout, /Overall:/);
      assert.match(
        run.stdout,
        /throughput: 8 task\(s\): open 2, claimed 2 \(expired leases 1\), completed 3, failed 1, deferred 0, hold 0; completion 37\.5%/,
      );
    });
  });

  test('--project filters by name/id and --json is a shorthand', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath, requests }) => {
      const byName = await runCliAsync(['--config', configPath, '--project', 'Beta', '--json']);
      assert.equal(byName.code, 0, `stderr: ${byName.stderr}`);
      const report = JSON.parse(byName.stdout);
      assert.equal(report.projectCount, 1);
      assert.equal(report.projects[0].projectId, 'p2');
      assert.equal(report.projects[0].projectName, 'Beta');
      assert.equal(report.overall.throughput.total, 2);
      assert.equal(report.nodes.total, 3);
      const paths = requests.map((request) => request.path);
      assert.equal(paths.includes('/api/lan/projects/p1/tasks'), false);
      assert.equal(paths.includes('/api/lan/projects/p2/tasks'), true);

      const deduped = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p1,Alpha',
        '--format',
        'json',
      ]);
      assert.equal(deduped.code, 0);
      assert.equal(JSON.parse(deduped.stdout).projectCount, 1);

      const all = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'all',
        '--format',
        'json',
      ]);
      assert.equal(all.code, 0);
      assert.equal(JSON.parse(all.stdout).projectCount, 2);
    });
  });

  test('unknown project exits 1 and lists known projects', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--project', 'nope']);
      assert.equal(run.code, 1);
      assert.match(run.stderr, /Project\(s\) not found on coordinator/);
      assert.match(run.stderr, /nope/);
      assert.match(run.stderr, /p1 \(Alpha\), p2 \(Beta\)/);
    });
  });

  test('missing /api/lan/nodes skips node health but keeps metrics and claims', async () => {
    const routes = fakeCoordinatorRoutes();
    delete routes['/api/lan/nodes'];
    await withFakeCoordinator(routes, async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'json']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      assert.match(run.stderr, /\/api\/lan\/nodes unavailable/);
      const report = JSON.parse(run.stdout);
      assert.deepEqual(report.nodes, {
        checked: false,
        total: 0,
        active: 0,
        stale: 0,
        revoked: 0,
      });
      assert.equal(report.overall.claims.checked, true);
      assert.equal(report.overall.claims.active, 2);
      assert.equal(report.overall.claims.conflictFiles, 1);
    });
  });

  test('missing claims endpoint marks claims unavailable for that project only', async () => {
    const routes = fakeCoordinatorRoutes();
    delete routes['/api/lan/projects/p1/claims'];
    await withFakeCoordinator(routes, async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'json']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      const report = JSON.parse(run.stdout);
      const p1 = report.projects.find((project) => project.projectId === 'p1');
      const p2 = report.projects.find((project) => project.projectId === 'p2');
      assert.equal(p1.claims.checked, false);
      assert.equal(p1.claims.active, 0);
      assert.equal(p1.claims.conflictFiles, 0);
      assert.equal(p2.claims.checked, true);
      assert.equal(report.overall.claims.checked, true);
      assert.equal(report.overall.claims.active, 0);
      assert.equal(report.overall.claims.conflictFiles, 0);
    });
  });

  test('coordinator errors exit 1 with the server message', async () => {
    const routes = fakeCoordinatorRoutes();
    routes['/api/lan/projects/p1/tasks'] = {
      __status: 500,
      body: { error: 'BOOM', message: 'coordinator exploded' },
    };
    await withFakeCoordinator(routes, async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'json']);
      assert.equal(run.code, 1);
      assert.match(run.stderr, /coordinator exploded/);
      assert.match(run.stderr, /status 500/);
    });
  });
});
