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
  auditProjectRecords,
  base64UrlToBuffer,
  certPemToDer,
  computeCertFingerprintSha256,
  DEFAULT_NODE_STALE_HOURS,
  DEFAULT_STALE_HOURS,
  derToCertPem,
  extractGithubPullRequestUrls,
  formatMarkdownReport,
  parseAuditArgs,
} from './audit-records.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(scriptsDir, 'audit-records.mjs');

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
    stale: false,
    updatedAt: '2026-12-20T12:00:00.000Z',
    createdAt: '2026-12-20T12:00:00.000Z',
    assignedNodeId: null,
    assignedAgent: null,
    ...overrides,
  };
}

function makeContext(taskId, links = {}, overrides = {}) {
  return {
    projectId: 'proj',
    taskId,
    task: { id: taskId },
    links: {
      outcomeIds: ['OUT-1'],
      decisionIds: [],
      meansKeys: [],
      evidenceIds: [],
      pullRequests: [],
      codePaths: [],
      intentLabel: null,
      version: 1,
      updatedAt: '2026-12-21T12:00:00.000Z',
      updatedBy: 'node-1',
      ...links,
    },
    ...overrides,
  };
}

function makeDecision(overrides = {}) {
  return {
    id: 'D-1',
    outcomeId: 'OUT-1',
    surface: null,
    status: 'open',
    question: 'Which means?',
    constraintIds: [],
    contenders: [],
    provisionalContenderId: null,
    verdict: null,
    budget: null,
    triggers: [],
    supersedesId: null,
    externalRef: null,
    version: 1,
    ...overrides,
  };
}

function makeEvidence(overrides = {}) {
  return {
    id: 'ev-1',
    targetType: 'decision',
    targetId: 'D-1',
    tier: 'agent_harness',
    kind: 'benchmark',
    uri: 'https://example.test/bench',
    result: 'pass',
    actorId: 'worker-1',
    at: '2026-12-27T12:00:00.000Z',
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

function audit(input) {
  return auditProjectRecords({
    projectId: 'proj',
    tasks: [],
    taskContexts: {},
    decisions: [],
    evidence: [],
    nowMs: NOW_MS,
    ...input,
  });
}

function runCli(args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: scriptsDir,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * Async CLI runner for tests that keep an in-process HTTP coordinator
 * alive: spawnSync would block this process's event loop, so the fake
 * server could never answer the CLI's requests. The async spawn keeps
 * the loop (and the server) live while the child runs.
 */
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
// expired_lease_tasks (lease-backed claimed tasks, PR #41)
// ---------------------------------------------------------------------------

describe('auditProjectRecords: expired_lease_tasks', () => {
  test('claimed task whose leaseExpiresAt is in the past is reported', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-lease-exp',
          status: 'claimed',
          title: 'Slow lease',
          claimedAt: hoursAgoIso(1),
          updatedAt: hoursAgoIso(1),
          leaseMs: 1_800_000,
          leaseExpiresAt: hoursAgoIso(0.5),
          assignedNodeId: 'node-9',
          assignedAgent: 'claude',
        }),
      ],
      taskContexts: { 't-lease-exp': makeContext('t-lease-exp') },
    });
    assert.equal(result.counts.claimedTasks, 1);
    assert.equal(result.counts.expiredLeaseTasks, 1);
    assert.equal(result.counts.staleClaimedTasks, 1);
    assert.equal(result.findings.expiredLeaseTasks.length, 1);
    const finding = result.findings.expiredLeaseTasks[0];
    assert.equal(finding.kind, 'expired_lease_tasks');
    assert.equal(finding.taskId, 't-lease-exp');
    assert.equal(finding.title, 'Slow lease');
    assert.equal(finding.status, 'claimed');
    assert.equal(finding.assignedNodeId, 'node-9');
    assert.equal(finding.assignedAgent, 'claude');
    assert.equal(finding.claimedAt, hoursAgoIso(1));
    assert.equal(finding.leaseExpiresAt, hoursAgoIso(0.5));
    assert.equal(finding.leaseMs, 1_800_000);
    assert.equal(finding.overdueHours, 0.5);
    assert.match(finding.detail, /lease expired 0\.5h ago by node-9/);
    assert.match(finding.detail, /lease 30m/);
    assert.match(finding.detail, /reclaim or release the claim/);
    assert.equal(result.findings.staleClaimedTasks[0], finding);
    assert.equal(result.counts.findings, 1);
    assert.equal(result.status, 'needs_attention');
  });

  test('an expired lease is reported even when claimedAt is fresh', () => {
    // claimed five minutes ago under a 30m lease that already expired:
    // the lease, not claimedAt age, decides.
    const result = audit({
      tasks: [
        makeTask({
          id: 't-quick-exp',
          status: 'claimed',
          claimedAt: hoursAgoIso(5 / 60),
          leaseMs: 1_800_000,
          leaseExpiresAt: hoursAgoIso(25 / 60),
        }),
      ],
      taskContexts: { 't-quick-exp': makeContext('t-quick-exp') },
    });
    assert.equal(result.counts.expiredLeaseTasks, 1);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 0);
    const finding = result.findings.expiredLeaseTasks[0];
    assert.equal(finding.taskId, 't-quick-exp');
    assert.equal(finding.overdueHours, 0.42);
  });

  test('a lease exactly at now counts as expired (<=)', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-edge',
          status: 'claimed',
          claimedAt: hoursAgoIso(0.5),
          leaseExpiresAt: iso(NOW_MS),
        }),
      ],
      taskContexts: { 't-edge': makeContext('t-edge') },
    });
    assert.equal(result.counts.expiredLeaseTasks, 1);
    assert.equal(result.findings.expiredLeaseTasks[0].taskId, 't-edge');
    assert.equal(result.findings.expiredLeaseTasks[0].overdueHours, 0);
  });

  test('an active lease is never stale, however old claimedAt is', () => {
    // Claimed ten hours ago but the lease keeps being renewed: healthy.
    const result = audit({
      tasks: [
        makeTask({
          id: 't-renewed',
          status: 'claimed',
          claimedAt: hoursAgoIso(10),
          updatedAt: hoursAgoIso(0.1),
          leaseMs: 1_800_000,
          leaseExpiresAt: hoursFromNowIso(0.5),
        }),
      ],
      taskContexts: { 't-renewed': makeContext('t-renewed') },
    });
    assert.equal(result.counts.claimedTasks, 1);
    assert.equal(result.counts.expiredLeaseTasks, 0);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 0);
    assert.equal(result.counts.staleClaimedTasks, 0);
    assert.equal(result.status, 'healthy');
  });

  test('staleHours does not rescue an expired lease', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-exp',
          status: 'claimed',
          claimedAt: hoursAgoIso(0.5),
          leaseExpiresAt: hoursAgoIso(0.25),
        }),
      ],
      taskContexts: { 't-exp': makeContext('t-exp') },
      staleHours: 100,
    });
    assert.equal(result.staleHours, 100);
    assert.equal(result.counts.expiredLeaseTasks, 1);
    assert.equal(result.counts.findings, 1);
  });

  test('unparseable leaseExpiresAt falls back to the legacy age path with a note', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-bad-lease',
          status: 'claimed',
          claimedAt: hoursAgoIso(6),
          updatedAt: hoursAgoIso(6),
          leaseExpiresAt: 'not-a-date',
        }),
      ],
      taskContexts: { 't-bad-lease': makeContext('t-bad-lease') },
    });
    assert.equal(result.counts.expiredLeaseTasks, 0);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    const finding = result.findings.legacyUnleasedStaleTasks[0];
    assert.equal(finding.kind, 'legacy_unleased_stale_tasks');
    assert.equal(finding.taskId, 't-bad-lease');
    assert.equal(finding.stalenessField, 'claimedAt');
    assert.equal(finding.ageHours, 6);
    assert.equal(finding.leaseExpiresAt, 'not-a-date');
    assert.match(finding.detail, /claimed 6h ago \(threshold 4h, from claimedAt\)/);
    assert.match(finding.detail, /leaseExpiresAt unparseable/);
  });

  test('empty-string leaseExpiresAt uses the legacy path without a note', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-empty-lease',
          status: 'claimed',
          claimedAt: hoursAgoIso(6),
          leaseExpiresAt: '',
        }),
      ],
      taskContexts: { 't-empty-lease': makeContext('t-empty-lease') },
    });
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    const finding = result.findings.legacyUnleasedStaleTasks[0];
    assert.equal(finding.leaseExpiresAt, null);
    assert.doesNotMatch(finding.detail, /unparseable/);
  });

  test('lease classification ignores leaseMs when leaseExpiresAt is present', () => {
    // leaseMs alone (without leaseExpiresAt) must not create a lease finding.
    const result = audit({
      tasks: [
        makeTask({
          id: 't-lease-ms-only',
          status: 'claimed',
          claimedAt: hoursAgoIso(0.5),
          leaseMs: 1_800_000,
        }),
      ],
      taskContexts: { 't-lease-ms-only': makeContext('t-lease-ms-only') },
    });
    assert.equal(result.counts.expiredLeaseTasks, 0);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 0);
  });

  test('only claimed tasks are classified by lease', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-open',
          status: 'open',
          leaseExpiresAt: hoursAgoIso(9),
        }),
        makeTask({
          id: 't-done',
          status: 'completed',
          leaseExpiresAt: hoursAgoIso(9),
        }),
      ],
      taskContexts: {
        't-open': makeContext('t-open'),
        't-done': makeContext('t-done'),
      },
    });
    assert.equal(result.counts.expiredLeaseTasks, 0);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 0);
  });
});

// ---------------------------------------------------------------------------
// legacy_unleased_stale_tasks (claimed before leases were stored)
// ---------------------------------------------------------------------------

describe('auditProjectRecords: legacy_unleased_stale_tasks', () => {
  test('claimed task older than the threshold is reported', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-stale',
          status: 'claimed',
          title: 'Slow task',
          claimedAt: hoursAgoIso(6),
          updatedAt: hoursAgoIso(6),
          assignedNodeId: 'node-9',
        }),
      ],
      taskContexts: { 't-stale': makeContext('t-stale') },
    });
    assert.equal(result.counts.claimedTasks, 1);
    assert.equal(result.counts.staleClaimedTasks, 1);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    assert.equal(result.counts.expiredLeaseTasks, 0);
    assert.equal(result.findings.legacyUnleasedStaleTasks.length, 1);
    const finding = result.findings.legacyUnleasedStaleTasks[0];
    assert.equal(finding.kind, 'legacy_unleased_stale_tasks');
    assert.equal(finding.taskId, 't-stale');
    assert.equal(finding.title, 'Slow task');
    assert.equal(finding.status, 'claimed');
    assert.equal(finding.assignedNodeId, 'node-9');
    assert.equal(finding.stalenessField, 'claimedAt');
    assert.equal(finding.ageHours, 6);
    assert.equal(finding.staleHours, DEFAULT_STALE_HOURS);
    assert.match(finding.detail, /claimed 6h ago by node-9 \(threshold 4h, from claimedAt\)/);
    assert.deepEqual(result.findings.staleClaimedTasks, [finding]);
    assert.equal(result.counts.findings, 1);
    assert.equal(result.status, 'needs_attention');
  });

  test('freshly claimed task is not stale', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-fresh',
          status: 'claimed',
          claimedAt: hoursAgoIso(1),
          updatedAt: hoursAgoIso(1),
        }),
      ],
      taskContexts: { 't-fresh': makeContext('t-fresh') },
    });
    assert.equal(result.counts.claimedTasks, 1);
    assert.equal(result.counts.staleClaimedTasks, 0);
    assert.deepEqual(result.findings.staleClaimedTasks, []);
    assert.equal(result.status, 'healthy');
  });

  test('a claim exactly at the threshold is not older than it', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-edge',
          status: 'claimed',
          claimedAt: hoursAgoIso(4),
          updatedAt: hoursAgoIso(4),
        }),
      ],
      taskContexts: { 't-edge': makeContext('t-edge') },
    });
    assert.equal(result.counts.staleClaimedTasks, 0);
    assert.equal(result.status, 'healthy');
  });

  test('falls back to updatedAt when claimedAt is missing', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-fallback',
          status: 'claimed',
          claimedAt: null,
          updatedAt: hoursAgoIso(10),
        }),
      ],
      taskContexts: { 't-fallback': makeContext('t-fallback') },
    });
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    const finding = result.findings.legacyUnleasedStaleTasks[0];
    assert.equal(finding.stalenessField, 'updatedAt');
    assert.equal(finding.ageHours, 10);
    assert.match(finding.detail, /from updatedAt/);
  });

  test('unparseable claimedAt falls back to updatedAt', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-bad-date',
          status: 'claimed',
          claimedAt: 'not-a-date',
          updatedAt: hoursAgoIso(10),
        }),
      ],
      taskContexts: { 't-bad-date': makeContext('t-bad-date') },
    });
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    assert.equal(result.findings.legacyUnleasedStaleTasks[0].stalenessField, 'updatedAt');
  });

  test('claimed task with no usable timestamps is skipped, not flagged', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-no-ts', status: 'claimed', claimedAt: null, updatedAt: null })],
      taskContexts: { 't-no-ts': makeContext('t-no-ts') },
    });
    assert.equal(result.counts.claimedTasks, 1);
    assert.equal(result.counts.staleClaimedTasks, 0);
    assert.equal(result.status, 'healthy');
  });

  test('future timestamps (clock skew) are not stale', () => {
    const result = audit({
      tasks: [
        makeTask({ id: 't-future', status: 'claimed', claimedAt: iso(NOW_MS + 2 * HOUR_MS) }),
      ],
      taskContexts: { 't-future': makeContext('t-future') },
    });
    assert.equal(result.counts.staleClaimedTasks, 0);
  });

  test('custom staleHours changes legacy detection', () => {
    const tasks = [
      makeTask({
        id: 't-2h',
        status: 'claimed',
        claimedAt: hoursAgoIso(2),
        updatedAt: hoursAgoIso(2),
      }),
    ];
    const taskContexts = { 't-2h': makeContext('t-2h') };
    const tight = audit({ tasks, taskContexts, staleHours: 1 });
    assert.equal(tight.counts.legacyUnleasedStaleTasks, 1);
    assert.equal(tight.findings.legacyUnleasedStaleTasks[0].staleHours, 1);
    assert.match(tight.findings.legacyUnleasedStaleTasks[0].detail, /threshold 1h/);
    const loose = audit({ tasks, taskContexts, staleHours: 12 });
    assert.equal(loose.counts.legacyUnleasedStaleTasks, 0);
    const fractional = audit({ tasks, taskContexts, staleHours: 1.5 });
    assert.equal(fractional.counts.legacyUnleasedStaleTasks, 1);
    assert.equal(fractional.staleHours, 1.5);
  });

  test('expired lease and legacy stale tasks aggregate under staleClaimedTasks', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-exp-lease',
          status: 'claimed',
          claimedAt: hoursAgoIso(1),
          leaseExpiresAt: hoursAgoIso(0.5),
          assignedNodeId: 'node-a',
        }),
        makeTask({
          id: 't-active-lease',
          status: 'claimed',
          claimedAt: hoursAgoIso(10),
          leaseExpiresAt: hoursFromNowIso(0.5),
        }),
        makeTask({
          id: 't-legacy',
          status: 'claimed',
          claimedAt: hoursAgoIso(6),
          updatedAt: hoursAgoIso(6),
        }),
        makeTask({ id: 't-open', status: 'open' }),
      ],
      taskContexts: {
        't-exp-lease': makeContext('t-exp-lease'),
        't-active-lease': makeContext('t-active-lease'),
        't-legacy': makeContext('t-legacy'),
        't-open': makeContext('t-open'),
      },
    });
    assert.equal(result.counts.claimedTasks, 3);
    assert.equal(result.counts.expiredLeaseTasks, 1);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    assert.equal(result.counts.staleClaimedTasks, 2);
    assert.deepEqual(
      result.findings.staleClaimedTasks.map((finding) => finding.kind),
      ['expired_lease_tasks', 'legacy_unleased_stale_tasks'],
    );
    assert.equal(result.findings.expiredLeaseTasks[0].taskId, 't-exp-lease');
    assert.equal(result.findings.legacyUnleasedStaleTasks[0].taskId, 't-legacy');
    assert.equal(result.counts.findings, 2);
    assert.equal(result.status, 'needs_attention');
  });
});

// ---------------------------------------------------------------------------
// expired_claims and offline_node_claims (file claims + node freshness)
// ---------------------------------------------------------------------------

describe('auditProjectRecords: file claims', () => {
  test('active claim held by a fresh node is healthy', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-1' })],
      nodes: [makeNode({ nodeId: 'node-1' })],
    });
    assert.equal(result.claimsChecked, true);
    assert.equal(result.nodesChecked, true);
    assert.equal(result.counts.claims, 1);
    assert.equal(result.counts.expiredClaims, 0);
    assert.equal(result.counts.offlineNodeClaims, 0);
    assert.equal(result.status, 'healthy');
  });

  test('claim whose expiresAt is in the past is reported as expired', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-old', expiresAt: hoursAgoIso(0.25) })],
      nodes: [makeNode({ nodeId: 'node-1' })],
    });
    assert.equal(result.counts.expiredClaims, 1);
    const finding = result.findings.expiredClaims[0];
    assert.equal(finding.kind, 'expired_claims');
    assert.equal(finding.claimId, 'c-old');
    assert.equal(finding.nodeId, 'node-1');
    assert.equal(finding.agentId, 'agent-1');
    assert.equal(finding.branch, 'feat/x');
    assert.deepEqual(finding.files, ['src/a.ts']);
    assert.equal(finding.expiresAt, hoursAgoIso(0.25));
    assert.match(finding.detail, /claim expired 0\.25h ago but still served as active/);
    assert.match(finding.detail, /release it/);
    assert.equal(result.status, 'needs_attention');
  });

  test('claim with a missing or unparseable expiresAt is reported as expired', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-bad', expiresAt: 'not-a-date' })],
      nodes: [makeNode({ nodeId: 'node-1' })],
    });
    assert.equal(result.counts.expiredClaims, 1);
    assert.match(result.findings.expiredClaims[0].detail, /expiresAt missing or unparseable/);
    assert.equal(result.findings.expiredClaims[0].expiresAt, 'not-a-date');
  });

  test('active claim held by a node that went silent is reported', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-silent', nodeId: 'node-quiet' })],
      nodes: [makeNode({ nodeId: 'node-quiet', lastSeenAt: hoursAgoIso(2) })],
    });
    assert.equal(result.counts.offlineNodeClaims, 1);
    const finding = result.findings.offlineNodeClaims[0];
    assert.equal(finding.kind, 'offline_node_claims');
    assert.equal(finding.claimId, 'c-silent');
    assert.equal(finding.nodeId, 'node-quiet');
    assert.equal(finding.nodeLastSeenAt, hoursAgoIso(2));
    assert.match(finding.detail, /holder node last seen 2h ago \(> 0\.5h threshold\)/);
    assert.match(finding.detail, /release the claim or revive the node/);
  });

  test('a node exactly at the node-stale threshold is not flagged', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-edge', nodeId: 'node-edge' })],
      nodes: [makeNode({ nodeId: 'node-edge', lastSeenAt: hoursAgoIso(0.5) })],
    });
    assert.equal(result.counts.offlineNodeClaims, 0);
    assert.equal(result.status, 'healthy');
  });

  test('custom nodeStaleHours changes detection', () => {
    const claims = [makeClaim({ claimId: 'c-1', nodeId: 'node-1' })];
    const nodes = [makeNode({ nodeId: 'node-1', lastSeenAt: hoursAgoIso(2) })];
    const strict = audit({ claims, nodes, nodeStaleHours: 1 });
    assert.equal(strict.counts.offlineNodeClaims, 1);
    assert.match(strict.findings.offlineNodeClaims[0].detail, /> 1h threshold/);
    const relaxed = audit({ claims, nodes, nodeStaleHours: 3 });
    assert.equal(relaxed.counts.offlineNodeClaims, 0);
    assert.equal(relaxed.nodeStaleHours, 3);
  });

  test('active claim held by a revoked node is reported', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-revoked', nodeId: 'node-r' })],
      nodes: [makeNode({ nodeId: 'node-r', revoked: true })],
    });
    assert.equal(result.counts.offlineNodeClaims, 1);
    assert.match(result.findings.offlineNodeClaims[0].detail, /holder node is revoked/);
  });

  test('active claim held by a node unknown to the coordinator is reported', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-orphan', nodeId: 'node-gone' })],
      nodes: [makeNode({ nodeId: 'node-1' })],
    });
    assert.equal(result.counts.offlineNodeClaims, 1);
    const finding = result.findings.offlineNodeClaims[0];
    assert.equal(finding.nodeLastSeenAt, null);
    assert.match(finding.detail, /holder node node-gone not in the coordinator node list/);
  });

  test('node with a missing lastSeenAt is reported', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-noseen', nodeId: 'node-noseen' })],
      nodes: [makeNode({ nodeId: 'node-noseen', lastSeenAt: null })],
    });
    assert.equal(result.counts.offlineNodeClaims, 1);
    assert.match(
      result.findings.offlineNodeClaims[0].detail,
      /holder node lastSeenAt missing or unparseable/,
    );
  });

  test('claim expiry is checked even when no node list is available', () => {
    const result = audit({
      claims: [makeClaim({ claimId: 'c-exp', expiresAt: hoursAgoIso(1) }), makeClaim()],
    });
    assert.equal(result.claimsChecked, true);
    assert.equal(result.nodesChecked, false);
    assert.equal(result.counts.claims, 2);
    assert.equal(result.counts.expiredClaims, 1);
    assert.equal(result.counts.offlineNodeClaims, 0);
  });

  test('claims omitted entirely skips claim checks', () => {
    const result = audit({});
    assert.equal(result.claimsChecked, false);
    assert.equal(result.nodesChecked, false);
    assert.equal(result.counts.claims, 0);
    assert.equal(result.counts.expiredClaims, 0);
    assert.equal(result.counts.offlineNodeClaims, 0);
    assert.deepEqual(result.findings.expiredClaims, []);
    assert.deepEqual(result.findings.offlineNodeClaims, []);
    assert.equal(result.status, 'healthy');
  });

  test('nodes provided without claims checks nothing claim-related', () => {
    const result = audit({ nodes: [makeNode({ lastSeenAt: hoursAgoIso(9) })] });
    assert.equal(result.nodesChecked, true);
    assert.equal(result.claimsChecked, false);
    assert.equal(result.counts.offlineNodeClaims, 0);
    assert.equal(result.status, 'healthy');
  });

  test('non-record claims and nodes are ignored safely', () => {
    const result = audit({
      claims: [null, 'junk', makeClaim({ claimId: 'c-ok' })],
      nodes: [undefined, makeNode({ nodeId: 'node-1' })],
    });
    assert.equal(result.counts.claims, 1);
    assert.equal(result.counts.expiredClaims, 0);
    assert.equal(result.counts.offlineNodeClaims, 0);
    assert.equal(result.status, 'healthy');
  });

  test('default nodeStaleHours is 0.5', () => {
    assert.equal(DEFAULT_NODE_STALE_HOURS, 0.5);
    assert.equal(audit({}).nodeStaleHours, 0.5);
  });
});

// ---------------------------------------------------------------------------
// completed_missing_pr
// ---------------------------------------------------------------------------

describe('auditProjectRecords: completed_missing_pr', () => {
  test('completed task with no stored PR links and no PR in resultSummary is reported', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-done',
          status: 'completed',
          title: 'Add audit endpoint',
          completedAt: hoursAgoIso(2),
          resultSummary: 'Done, merged manually',
        }),
      ],
      taskContexts: { 't-done': makeContext('t-done') },
    });
    assert.equal(result.counts.completedTasks, 1);
    assert.equal(result.counts.completedMissingPr, 1);
    const finding = result.findings.completedMissingPr[0];
    assert.equal(finding.kind, 'completed_missing_pr');
    assert.equal(finding.taskId, 't-done');
    assert.equal(finding.title, 'Add audit endpoint');
    assert.equal(finding.status, 'completed');
    assert.equal(finding.completedAt, hoursAgoIso(2));
    assert.equal(finding.resultSummary, 'Done, merged manually');
    assert.match(finding.detail, /no PR links in taskContext\.links\.pullRequests/);
    assert.match(finding.detail, /no GitHub PR URL in resultSummary/);
  });

  test('stored PR link in taskContext.links.pullRequests clears the finding', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-done', status: 'completed', resultSummary: null })],
      taskContexts: {
        't-done': makeContext('t-done', {
          pullRequests: ['https://github.com/simnova/OpenClinXR/pull/123'],
        }),
      },
    });
    assert.equal(result.counts.completedMissingPr, 0);
  });

  test('GitHub PR URL in resultSummary clears the finding', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-done',
          status: 'completed',
          resultSummary: 'Merged https://github.com/simnova/OpenClinXR/pull/123 from node-2',
        }),
      ],
      taskContexts: { 't-done': makeContext('t-done', { pullRequests: [] }) },
    });
    assert.equal(result.counts.completedMissingPr, 0);
  });

  test('non-GitHub or malformed PR URLs do not clear the finding', () => {
    const result = audit({
      tasks: [
        makeTask({ id: 't-a', status: 'completed', resultSummary: 'See https://example.com/pr/1' }),
        makeTask({
          id: 't-b',
          status: 'completed',
          resultSummary: 'See https://github.com/a/b/pulls/1',
        }),
      ],
      taskContexts: { 't-a': makeContext('t-a'), 't-b': makeContext('t-b') },
    });
    assert.equal(result.counts.completedMissingPr, 2);
    assert.deepEqual(
      result.findings.completedMissingPr.map((finding) => finding.taskId),
      ['t-a', 't-b'],
    );
  });

  test('PR URL in the description only does not clear the finding', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-done',
          status: 'completed',
          description: 'Tracks https://github.com/simnova/OpenClinXR/pull/99',
          resultSummary: null,
        }),
      ],
      taskContexts: { 't-done': makeContext('t-done', { pullRequests: [] }) },
    });
    assert.equal(result.counts.completedMissingPr, 1);
  });

  test('missing task context still audits resultSummary', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-done', status: 'completed', resultSummary: null })],
      taskContexts: {},
    });
    assert.equal(result.counts.completedMissingPr, 1);
    // The same task also has no known outcome links, so it is unlinked too.
    assert.equal(result.counts.unlinkedTasks, 1);
  });

  test('failed tasks are not audited for PRs', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-failed', status: 'failed', resultSummary: 'gave up' })],
      taskContexts: { 't-failed': makeContext('t-failed') },
    });
    assert.equal(result.counts.completedMissingPr, 0);
  });
});

// ---------------------------------------------------------------------------
// unlinked_tasks
// ---------------------------------------------------------------------------

describe('auditProjectRecords: unlinked_tasks', () => {
  test('task with no outcomeIds linked is reported', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-1', status: 'open', title: 'Sketch widget' })],
      taskContexts: {
        't-1': makeContext('t-1', { outcomeIds: [], decisionIds: ['D-1'], evidenceIds: ['ev-1'] }),
      },
    });
    assert.equal(result.counts.unlinkedTasks, 1);
    const finding = result.findings.unlinkedTasks[0];
    assert.equal(finding.kind, 'unlinked_tasks');
    assert.equal(finding.taskId, 't-1');
    assert.equal(finding.title, 'Sketch widget');
    assert.equal(finding.status, 'open');
    assert.equal(finding.detail, 'no outcomeIds linked in task context');
  });

  test('decision/evidence/means links alone do not clear the finding', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-1' })],
      taskContexts: {
        't-1': makeContext('t-1', {
          outcomeIds: [],
          decisionIds: ['D-1'],
          meansKeys: ['means-a'],
          evidenceIds: ['ev-1'],
        }),
      },
    });
    assert.equal(result.counts.unlinkedTasks, 1);
  });

  test('task with outcomeIds linked is not reported', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-1', status: 'completed' })],
      taskContexts: { 't-1': makeContext('t-1', { outcomeIds: ['OUT-1', 'OUT-2'] }) },
    });
    assert.equal(result.counts.unlinkedTasks, 0);
  });

  test('task with no context is treated as unlinked', () => {
    const result = audit({
      tasks: [makeTask({ id: 't-orphan', status: 'completed' })],
      taskContexts: {},
    });
    assert.equal(result.counts.unlinkedTasks, 1);
    assert.equal(result.findings.unlinkedTasks[0].taskId, 't-orphan');
  });

  test('task-context taskLinks is accepted when links is absent', () => {
    const context = makeContext('t-1');
    const { links, ...withoutLinks } = context;
    const result = audit({
      tasks: [makeTask({ id: 't-1' })],
      taskContexts: { 't-1': { ...withoutLinks, taskLinks: links } },
    });
    assert.equal(result.counts.unlinkedTasks, 0);
  });
});

// ---------------------------------------------------------------------------
// open_decisions_without_evidence
// ---------------------------------------------------------------------------

describe('auditProjectRecords: open_decisions_without_evidence', () => {
  test('open and revisit_flagged decisions without evidence are reported', () => {
    const result = audit({
      decisions: [
        makeDecision({
          id: 'D-1',
          status: 'open',
          question: 'Which renderer?',
          outcomeId: 'OUT-XR-01',
        }),
        makeDecision({ id: 'D-2', status: 'revisit_flagged' }),
        makeDecision({ id: 'D-3', status: 'awaiting_real_surface' }),
        makeDecision({ id: 'D-4', status: 'certified' }),
        makeDecision({ id: 'D-5', status: 'retired' }),
      ],
      evidence: [makeEvidence({ id: 'ev-wrong', targetId: 'D-3' })],
    });
    assert.equal(result.counts.decisions, 5);
    assert.equal(result.counts.openProvisionalDecisions, 2);
    assert.equal(result.counts.openDecisionsWithoutEvidence, 2);
    assert.deepEqual(
      result.findings.openDecisionsWithoutEvidence.map((finding) => finding.decisionId),
      ['D-1', 'D-2'],
    );
    const finding = result.findings.openDecisionsWithoutEvidence[0];
    assert.equal(finding.kind, 'open_decisions_without_evidence');
    assert.equal(finding.outcomeId, 'OUT-XR-01');
    assert.equal(finding.status, 'open');
    assert.equal(finding.question, 'Which renderer?');
    assert.equal(finding.evidenceCount, 0);
    assert.equal(finding.detail, 'status "open" with 0 linked evidence records');
  });

  test('decision-targeted evidence clears the finding', () => {
    const result = audit({
      decisions: [makeDecision({ id: 'D-1', status: 'open' })],
      evidence: [
        makeEvidence({ id: 'ev-1', targetType: 'decision', targetId: 'D-1' }),
        makeEvidence({ id: 'ev-2', targetType: 'decision', targetId: 'D-other' }),
      ],
    });
    assert.equal(result.counts.openDecisionsWithoutEvidence, 0);
    assert.equal(result.counts.evidence, 2);
  });

  test('contender-targeted evidence clears the finding', () => {
    const result = audit({
      decisions: [
        makeDecision({
          id: 'D-1',
          status: 'open',
          contenders: [{ id: 'D-1:opt-1' }, { id: 'D-1:opt-2' }],
        }),
      ],
      evidence: [
        makeEvidence({ id: 'ev-1', targetType: 'contender', targetId: 'D-1:opt-2' }),
        makeEvidence({ id: 'ev-2', targetType: 'outcome', targetId: 'D-1' }),
      ],
    });
    assert.equal(result.counts.openDecisionsWithoutEvidence, 0);
  });

  test('evidence aimed at another decision does not clear the finding', () => {
    const result = audit({
      decisions: [
        makeDecision({ id: 'D-1', status: 'open', contenders: [{ id: 'D-1:opt-1' }] }),
        makeDecision({ id: 'D-2', status: 'open' }),
      ],
      evidence: [
        makeEvidence({ id: 'ev-1', targetType: 'decision', targetId: 'D-2' }),
        makeEvidence({ id: 'ev-2', targetType: 'contender', targetId: 'D-9:opt-1' }),
      ],
    });
    // D-2 has direct evidence; D-1 has none (its contender differs from
    // the recorded one).
    assert.deepEqual(
      result.findings.openDecisionsWithoutEvidence.map((finding) => finding.decisionId),
      ['D-1'],
    );
  });

  test('decisions with a missing or unknown status are skipped', () => {
    const result = audit({
      decisions: [
        makeDecision({ id: 'D-1', status: null }),
        makeDecision({ id: 'D-2', status: undefined }),
      ],
      evidence: [],
    });
    assert.equal(result.counts.openProvisionalDecisions, 0);
    assert.equal(result.counts.openDecisionsWithoutEvidence, 0);
    assert.equal(result.counts.decisions, 2);
  });
});

// ---------------------------------------------------------------------------
// healthy projects, defaults, structure, determinism
// ---------------------------------------------------------------------------

describe('auditProjectRecords: healthy projects and defaults', () => {
  test('a fully consistent project with leases and claims is healthy', () => {
    const result = audit({
      tasks: [
        makeTask({ id: 't-open', status: 'open' }),
        makeTask({
          id: 't-legacy-fresh',
          status: 'claimed',
          claimedAt: hoursAgoIso(1),
          updatedAt: hoursAgoIso(1),
        }),
        makeTask({
          id: 't-leased-live',
          status: 'claimed',
          claimedAt: hoursAgoIso(10),
          updatedAt: hoursAgoIso(0.1),
          leaseMs: 43_200_000,
          leaseExpiresAt: hoursFromNowIso(0.5),
        }),
        makeTask({
          id: 't-done',
          status: 'completed',
          completedAt: hoursAgoIso(2),
          resultSummary: 'Merged https://github.com/simnova/OpenClinXR/pull/123',
        }),
      ],
      taskContexts: {
        't-open': makeContext('t-open'),
        't-legacy-fresh': makeContext('t-legacy-fresh'),
        't-leased-live': makeContext('t-leased-live'),
        't-done': makeContext('t-done', {
          pullRequests: ['https://github.com/simnova/OpenClinXR/pull/123'],
        }),
      },
      decisions: [makeDecision({ id: 'D-1', status: 'open' })],
      evidence: [makeEvidence({ id: 'ev-1', targetType: 'decision', targetId: 'D-1' })],
      claims: [
        makeClaim({ claimId: 'c-1', nodeId: 'node-1' }),
        makeClaim({ claimId: 'c-2', nodeId: 'node-2' }),
      ],
      nodes: [makeNode({ nodeId: 'node-1' }), makeNode({ nodeId: 'node-2' })],
    });
    assert.equal(result.status, 'healthy');
    assert.equal(result.counts.findings, 0);
    assert.deepEqual(result.findings.staleClaimedTasks, []);
    assert.deepEqual(result.findings.expiredLeaseTasks, []);
    assert.deepEqual(result.findings.legacyUnleasedStaleTasks, []);
    assert.deepEqual(result.findings.expiredClaims, []);
    assert.deepEqual(result.findings.offlineNodeClaims, []);
    assert.deepEqual(result.findings.completedMissingPr, []);
    assert.deepEqual(result.findings.unlinkedTasks, []);
    assert.deepEqual(result.findings.openDecisionsWithoutEvidence, []);
    assert.deepEqual(result.counts, {
      tasks: 4,
      claimedTasks: 2,
      completedTasks: 1,
      decisions: 1,
      openProvisionalDecisions: 1,
      evidence: 1,
      staleClaimedTasks: 0,
      expiredLeaseTasks: 0,
      legacyUnleasedStaleTasks: 0,
      claims: 2,
      expiredClaims: 0,
      offlineNodeClaims: 0,
      completedMissingPr: 0,
      unlinkedTasks: 0,
      openDecisionsWithoutEvidence: 0,
      findings: 0,
    });
  });

  test('an empty project is vacuously healthy', () => {
    const result = audit({});
    assert.equal(result.status, 'healthy');
    assert.equal(result.counts.tasks, 0);
    assert.equal(result.counts.findings, 0);
  });

  test('defaults: staleHours 4, nodeStaleHours 0.5, generatedAt from nowMs', () => {
    const result = audit({});
    assert.equal(DEFAULT_STALE_HOURS, 4);
    assert.equal(result.staleHours, 4);
    assert.equal(result.nodeStaleHours, 0.5);
    assert.equal(result.generatedAt, new Date(NOW_MS).toISOString());
    assert.equal(result.projectId, 'proj');
  });

  test('non-string projectId is normalized', () => {
    const result = auditProjectRecords({
      projectId: 42,
      tasks: [],
      taskContexts: {},
      decisions: [],
      evidence: [],
      nowMs: NOW_MS,
    });
    assert.equal(result.projectId, '');
  });
});

describe('auditProjectRecords: counts, formats and determinism', () => {
  const mixedInput = () => ({
    projectId: 'mixed',
    tasks: [
      makeTask({
        id: 't-stale',
        status: 'claimed',
        title: 'Stale',
        claimedAt: hoursAgoIso(9),
        updatedAt: hoursAgoIso(9),
      }),
      makeTask({ id: 't-done', status: 'completed', title: 'Done', resultSummary: 'no PR' }),
      makeTask({ id: 't-open-unlinked', status: 'open', title: 'Fresh' }),
      makeTask({ id: 't-done-ok', status: 'completed', title: 'Done ok', resultSummary: null }),
    ],
    taskContexts: {
      't-stale': makeContext('t-stale'),
      't-done': makeContext('t-done', { pullRequests: [] }),
      't-open-unlinked': makeContext('t-open-unlinked', { outcomeIds: [] }),
      't-done-ok': makeContext('t-done-ok', {
        pullRequests: ['https://github.com/simnova/OpenClinXR/pull/7'],
      }),
    },
    decisions: [
      makeDecision({ id: 'D-open', status: 'open' }),
      makeDecision({ id: 'D-flagged', status: 'revisit_flagged' }),
    ],
    evidence: [makeEvidence({ id: 'ev-d1', targetType: 'decision', targetId: 'D-flagged' })],
    nowMs: NOW_MS,
    staleHours: 4,
  });

  test('mixed project: one finding per category with consistent counts', () => {
    const result = auditProjectRecords(mixedInput());
    assert.equal(result.projectId, 'mixed');
    assert.equal(result.counts.tasks, 4);
    assert.equal(result.counts.claimedTasks, 1);
    assert.equal(result.counts.completedTasks, 2);
    assert.equal(result.counts.decisions, 2);
    assert.equal(result.counts.openProvisionalDecisions, 2);
    assert.equal(result.counts.evidence, 1);
    assert.equal(result.counts.staleClaimedTasks, 1);
    assert.equal(result.counts.expiredLeaseTasks, 0);
    assert.equal(result.counts.legacyUnleasedStaleTasks, 1);
    assert.equal(result.counts.claims, 0);
    assert.equal(result.counts.expiredClaims, 0);
    assert.equal(result.counts.offlineNodeClaims, 0);
    assert.equal(result.counts.completedMissingPr, 1);
    assert.equal(result.counts.unlinkedTasks, 1);
    assert.equal(result.counts.openDecisionsWithoutEvidence, 1);
    assert.equal(result.counts.findings, 4);
    assert.equal(result.status, 'needs_attention');
    assert.equal(result.findings.legacyUnleasedStaleTasks[0].taskId, 't-stale');
    assert.equal(result.findings.completedMissingPr[0].taskId, 't-done');
    assert.equal(result.findings.unlinkedTasks[0].taskId, 't-open-unlinked');
    assert.equal(result.findings.openDecisionsWithoutEvidence[0].decisionId, 'D-open');
  });

  test('identical inputs produce identical results', () => {
    assert.deepEqual(auditProjectRecords(mixedInput()), auditProjectRecords(mixedInput()));
  });

  test('taskContexts may be an array of context records', () => {
    const tasks = [makeTask({ id: 't-done', status: 'completed', resultSummary: null })];
    const contexts = [makeContext('t-done')];
    const asArray = audit({ tasks, taskContexts: contexts });
    const asObject = audit({ tasks, taskContexts: { 't-done': contexts[0] } });
    assert.deepEqual(asArray, asObject);
    assert.equal(asArray.counts.unlinkedTasks, 0);
    assert.equal(asArray.counts.completedMissingPr, 1);
  });

  test('non-record entries in input arrays are ignored safely', () => {
    const result = audit({
      tasks: [null, 'junk', makeTask({ id: 't-1' })],
      taskContexts: { 't-1': makeContext('t-1') },
      decisions: [undefined, makeDecision({ id: 'D-1', status: 'open' })],
      evidence: [makeEvidence({ targetId: 'D-1' })],
    });
    assert.equal(result.counts.tasks, 1);
    assert.equal(result.counts.decisions, 1);
    assert.equal(result.status, 'healthy');
  });
});

// ---------------------------------------------------------------------------
// GitHub PR URL extraction helper
// ---------------------------------------------------------------------------

describe('extractGithubPullRequestUrls', () => {
  test('finds unique GitHub PR URLs across texts', () => {
    const found = extractGithubPullRequestUrls(
      'merged https://github.com/simnova/OpenClinXR/pull/123 and https://github.com/a/b/pull/9',
      'again https://github.com/simnova/OpenClinXR/pull/123',
      null,
      '',
    );
    assert.deepEqual(found, [
      'https://github.com/simnova/OpenClinXR/pull/123',
      'https://github.com/a/b/pull/9',
    ]);
  });

  test('ignores non-PR and non-GitHub URLs', () => {
    assert.deepEqual(
      extractGithubPullRequestUrls('see https://github.com/a/b/issues/5 and https://example.com/x'),
      [],
    );
    assert.deepEqual(extractGithubPullRequestUrls('https://github.com/a/b/pulls/9'), []);
  });

  test('returns empty for non-string input', () => {
    assert.deepEqual(extractGithubPullRequestUrls(null, undefined, 42), []);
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
    // Whitespace (CRLF) inside PEM is tolerated.
    assert.deepEqual(certPemToDer(pem.replace(/\n/g, '\r\n')), der);
  });

  test('computeCertFingerprintSha256 is sha256 over the DER bytes', () => {
    const der = Buffer.from('intentmeans-audit-test', 'utf8');
    const fingerprint = computeCertFingerprintSha256(derToCertPem(der));
    assert.match(fingerprint, /^sha256:[0-9a-f]{64}$/);
    assert.equal(fingerprint, `sha256:${createHash('sha256').update(der).digest('hex')}`);
  });
});

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

describe('parseAuditArgs', () => {
  test('defaults: no projects (all), staleHours 4, nodeStaleHours 0.5, format text', () => {
    const parsed = parseAuditArgs([]);
    assert.deepEqual(parsed.projects, []);
    assert.equal(parsed.staleHours, 4);
    assert.equal(parsed.nodeStaleHours, 0.5);
    assert.equal(parsed.format, 'text');
    assert.equal(parsed.json, false);
    assert.equal(parsed.help, false);
    assert.equal(parsed.config, undefined);
    assert.equal(parsed.server, undefined);
    assert.equal(parsed.tlsCert, undefined);
    assert.equal(parsed.tlsPin, undefined);
  });

  test('parses space-separated and inline = values', () => {
    assert.deepEqual(parseAuditArgs(['--project', 'p1', '--stale-hours', '2']), {
      config: undefined,
      server: undefined,
      tlsCert: undefined,
      tlsPin: undefined,
      format: 'text',
      projects: ['p1'],
      staleHours: 2,
      nodeStaleHours: 0.5,
      json: false,
      help: false,
    });
    const inline = parseAuditArgs(['--project=all', '--stale-hours=2.5', '--json']);
    assert.deepEqual(inline.projects, []);
    assert.equal(inline.staleHours, 2.5);
    assert.equal(inline.json, true);
    assert.equal(inline.format, 'json');
  });

  test('--project is repeatable and accepts comma-separated lists', () => {
    assert.deepEqual(parseAuditArgs(['--project', 'p1', '--project', 'p2']).projects, ['p1', 'p2']);
    assert.deepEqual(parseAuditArgs(['--project', 'p1,p2']).projects, ['p1', 'p2']);
    assert.deepEqual(parseAuditArgs(['--project', 'p1, p2', '--project=p3']).projects, [
      'p1',
      'p2',
      'p3',
    ]);
    assert.deepEqual(parseAuditArgs(['--project', 'Alpha', '--project', 'p2']).projects, [
      'Alpha',
      'p2',
    ]);
    // 'all' resolves to the same selection as the default.
    assert.deepEqual(parseAuditArgs(['--project', 'all']).projects, []);
    assert.deepEqual(parseAuditArgs(['--project', 'ALL']).projects, []);
  });

  test('--project "all" cannot be combined with other projects', () => {
    assert.throws(
      () => parseAuditArgs(['--project', 'all', '--project', 'p1']),
      /--project "all" cannot be combined/,
    );
    assert.throws(
      () => parseAuditArgs(['--project', 'p1,all']),
      /--project "all" cannot be combined/,
    );
  });

  test('parses config, server, tls-cert and tls-pin', () => {
    const parsed = parseAuditArgs([
      '--config',
      '~/.intentmeans/lan-node.json',
      '--server',
      'https://192.168.1.5:4310',
      '--tls-cert',
      '/tmp/lan.crt',
      '--tls-pin',
      'sha256:1234',
    ]);
    assert.equal(parsed.config, '~/.intentmeans/lan-node.json');
    assert.equal(parsed.server, 'https://192.168.1.5:4310');
    assert.equal(parsed.tlsCert, '/tmp/lan.crt');
    assert.equal(parsed.tlsPin, 'sha256:1234');
  });

  test('--format accepts text, markdown, md, and json', () => {
    assert.equal(parseAuditArgs(['--format', 'text']).format, 'text');
    assert.equal(parseAuditArgs(['--format', 'markdown']).format, 'markdown');
    assert.equal(parseAuditArgs(['--format', 'md']).format, 'markdown');
    assert.equal(parseAuditArgs(['--format', 'json']).format, 'json');
    assert.equal(parseAuditArgs(['--format', 'json']).json, true);
    assert.equal(parseAuditArgs(['--format', 'MARKDOWN']).format, 'markdown');
    assert.equal(parseAuditArgs(['--format=markdown']).format, 'markdown');
  });

  test('--format takes precedence over --json', () => {
    const parsed = parseAuditArgs(['--json', '--format', 'markdown']);
    assert.equal(parsed.format, 'markdown');
    assert.equal(parsed.json, false);
    const flipped = parseAuditArgs(['--format', 'json', '--json']);
    assert.equal(flipped.format, 'json');
    assert.equal(flipped.json, true);
  });

  test('--json and --json=false map onto the format', () => {
    assert.equal(parseAuditArgs(['--json']).format, 'json');
    assert.equal(parseAuditArgs(['--json']).json, true);
    assert.equal(parseAuditArgs(['--json=false']).format, 'text');
    assert.equal(parseAuditArgs(['--json=false']).json, false);
  });

  test('invalid --format values are rejected', () => {
    assert.throws(() => parseAuditArgs(['--format', 'yaml']), /Invalid --format/);
    assert.throws(() => parseAuditArgs(['--format']), /Missing value for --format/);
    assert.throws(() => parseAuditArgs(['--format=']), /Missing value for --format/);
  });

  test('parses node-stale-hours including fractions', () => {
    assert.equal(parseAuditArgs(['--node-stale-hours', '1.5']).nodeStaleHours, 1.5);
    assert.equal(parseAuditArgs(['--node-stale-hours=0.25']).nodeStaleHours, 0.25);
    assert.equal(parseAuditArgs(['--node-stale-hours', '2']).nodeStaleHours, 2);
    assert.throws(
      () => parseAuditArgs(['--node-stale-hours', 'abc']),
      /Invalid --node-stale-hours/,
    );
    assert.throws(() => parseAuditArgs(['--node-stale-hours=-1']), /Invalid --node-stale-hours/);
    assert.throws(() => parseAuditArgs(['--node-stale-hours']), /Missing value/);
  });

  test('help flags', () => {
    assert.equal(parseAuditArgs(['-h']).help, true);
    assert.equal(parseAuditArgs(['--help']).help, true);
  });

  test('rejects unknown options', () => {
    assert.throws(() => parseAuditArgs(['--bogus']), /Unknown option: --bogus/);
    assert.throws(() => parseAuditArgs(['--projects', 'p1']), /Unknown option: --projects/);
  });

  test('rejects unexpected positional arguments', () => {
    assert.throws(() => parseAuditArgs(['projects']), /Unexpected argument: projects/);
  });

  test('rejects missing values', () => {
    assert.throws(() => parseAuditArgs(['--project']), /Missing value for --project/);
    assert.throws(() => parseAuditArgs(['--project', '']), /Missing value for --project/);
    assert.throws(() => parseAuditArgs(['--project', ',,']), /Missing value for --project/);
    assert.throws(() => parseAuditArgs(['--project', '--json']), /Missing value for --project/);
    assert.throws(() => parseAuditArgs(['--stale-hours']), /Missing value for --stale-hours/);
    assert.throws(() => parseAuditArgs(['--stale-hours', '-1']), /Missing value for --stale-hours/);
  });

  test('rejects invalid stale-hours values', () => {
    assert.throws(() => parseAuditArgs(['--stale-hours', 'abc']), /Invalid --stale-hours/);
    assert.throws(() => parseAuditArgs(['--stale-hours=-1']), /Invalid --stale-hours/);
    assert.throws(() => parseAuditArgs(['--stale-hours', 'NaN']), /Invalid --stale-hours/);
  });

  test('json with an invalid inline value is rejected', () => {
    assert.throws(() => parseAuditArgs(['--json=yes']), /Option --json does not take a value/);
  });
});

// ---------------------------------------------------------------------------
// Markdown report rendering (pure function over the report object)
// ---------------------------------------------------------------------------

describe('formatMarkdownReport', () => {
  const expiredLeaseFinding = {
    kind: 'expired_lease_tasks',
    taskId: 't-3',
    title: 'Renew lease flow',
    status: 'claimed',
    assignedNodeId: 'node-9',
    assignedAgent: 'claude',
    claimedAt: '2026-12-28T10:30:00.000Z',
    updatedAt: '2026-12-28T11:30:00.000Z',
    leaseExpiresAt: '2026-12-28T11:30:00.000Z',
    leaseMs: 1_800_000,
    overdueHours: 0.5,
    staleHours: 4,
    detail:
      'lease expired 0.5h ago by node-9 (lease 30m, leaseExpiresAt 2026-12-28T11:30:00.000Z); reclaim or release the claim',
  };
  const legacyFinding = {
    kind: 'legacy_unleased_stale_tasks',
    taskId: 't-4',
    title: 'Old claim',
    status: 'claimed',
    assignedNodeId: 'node-2',
    assignedAgent: null,
    claimedAt: '2026-12-28T03:00:00.000Z',
    updatedAt: '2026-12-28T03:00:00.000Z',
    leaseExpiresAt: null,
    stalenessField: 'claimedAt',
    ageHours: 9,
    staleHours: 4,
    detail: 'claimed 9h ago by node-2 (threshold 4h, from claimedAt)',
  };
  const expiredClaimFinding = {
    kind: 'expired_claims',
    claimId: 'c-9',
    nodeId: 'node-x',
    agentId: 'a1',
    branch: 'feat/y',
    worktree: '/wt/a1',
    files: ['src/b.ts'],
    expiresAt: '2026-12-28T11:45:00.000Z',
    detail: 'claim expired 0.25h ago but still served as active; release it',
  };
  const offlineClaimFinding = {
    kind: 'offline_node_claims',
    claimId: 'c-7',
    nodeId: 'node-off',
    agentId: 'a2',
    branch: 'feat/z',
    worktree: '/wt/a2',
    files: ['src/a.ts', 'src/b.ts'],
    expiresAt: '2026-12-28T12:15:00.000Z',
    nodeLastSeenAt: '2026-12-28T10:30:00.000Z',
    detail:
      'holder node last seen 1.5h ago (> 0.5h threshold); release the claim or revive the node',
  };

  function findingsFixture() {
    return {
      staleClaimedTasks: [expiredLeaseFinding, legacyFinding],
      expiredLeaseTasks: [expiredLeaseFinding],
      legacyUnleasedStaleTasks: [legacyFinding],
      expiredClaims: [expiredClaimFinding],
      offlineNodeClaims: [offlineClaimFinding],
      completedMissingPr: [],
      unlinkedTasks: [],
      openDecisionsWithoutEvidence: [],
    };
  }

  function reportFixture() {
    return {
      generatedAt: '2026-12-28T12:00:00.000Z',
      staleHours: 4,
      nodeStaleHours: 0.5,
      projectsAudited: 2,
      projects: [
        {
          projectId: 'p1',
          projectName: 'Alpha',
          generatedAt: '2026-12-28T12:00:00.000Z',
          staleHours: 4,
          nodeStaleHours: 0.5,
          claimsChecked: true,
          nodesChecked: true,
          counts: {
            tasks: 12,
            claimedTasks: 3,
            completedTasks: 7,
            decisions: 4,
            openProvisionalDecisions: 2,
            evidence: 5,
            staleClaimedTasks: 2,
            expiredLeaseTasks: 1,
            legacyUnleasedStaleTasks: 1,
            claims: 3,
            expiredClaims: 1,
            offlineNodeClaims: 1,
            completedMissingPr: 0,
            unlinkedTasks: 0,
            openDecisionsWithoutEvidence: 0,
            findings: 4,
          },
          findings: findingsFixture(),
          status: 'needs_attention',
          modelConfigured: true,
          intentApprovalStatus: 'approved',
        },
        {
          projectId: 'p2',
          projectName: null,
          generatedAt: '2026-12-28T12:00:00.000Z',
          staleHours: 4,
          nodeStaleHours: 0.5,
          claimsChecked: false,
          nodesChecked: false,
          counts: {
            tasks: 2,
            claimedTasks: 0,
            completedTasks: 2,
            decisions: 1,
            openProvisionalDecisions: 0,
            evidence: 1,
            staleClaimedTasks: 0,
            expiredLeaseTasks: 0,
            legacyUnleasedStaleTasks: 0,
            claims: 0,
            expiredClaims: 0,
            offlineNodeClaims: 0,
            completedMissingPr: 0,
            unlinkedTasks: 0,
            openDecisionsWithoutEvidence: 0,
            findings: 0,
          },
          findings: {
            staleClaimedTasks: [],
            expiredLeaseTasks: [],
            legacyUnleasedStaleTasks: [],
            expiredClaims: [],
            offlineNodeClaims: [],
            completedMissingPr: [],
            unlinkedTasks: [],
            openDecisionsWithoutEvidence: [],
          },
          status: 'healthy',
          modelConfigured: true,
          intentApprovalStatus: 'approved',
        },
      ],
      totals: {
        projects: 2,
        healthy: 1,
        needsAttention: 1,
        findings: 4,
        expiredLeaseTasks: 1,
        legacyUnleasedStaleTasks: 1,
        expiredClaims: 1,
        offlineNodeClaims: 1,
        completedMissingPr: 0,
        unlinkedTasks: 0,
        openDecisionsWithoutEvidence: 0,
      },
      status: 'needs_attention',
    };
  }

  test('renders a header, meta line, and one table row per project', () => {
    const md = formatMarkdownReport(reportFixture());
    assert.match(md, /^# LAN records audit\n/);
    assert.match(
      md,
      /Generated 2026-12-28T12:00:00\.000Z · 2 project\(s\) audited · stale threshold 4h · node-stale threshold 0\.5h/,
    );
    assert.match(md, /\| Project \| Tasks \| Decisions \| Claims \| Findings \| Status \|/);
    assert.match(md, /\| --- \| --- \| --- \| --- \| --- \| --- \|/);
    assert.match(
      md,
      /\| `p1` \(Alpha\) \| 12 \(3 claimed, 7 completed\) \| 4 \| 3 active \| 4 \| \*\*needs attention\*\* \|/,
    );
    assert.match(md, /\| `p2` \| 2 \(0 claimed, 2 completed\) \| 1 \| — \| 0 \| healthy \|/);
  });

  test('renders grouped findings only for projects with findings', () => {
    const md = formatMarkdownReport(reportFixture());
    assert.match(md, /## Findings\n/);
    assert.match(md, /### `p1` \(Alpha\)/);
    assert.match(md, /- \*\*expired_lease_tasks \(1\)\*\*/);
    assert.match(
      md,
      / {2}- `t-3` "Renew lease flow" — lease expired 0\.5h ago, lease 30m, node `node-9`; reclaim or release the claim\./,
    );
    assert.match(md, /- \*\*legacy_unleased_stale_tasks \(1\)\*\*/);
    assert.match(
      md,
      / {2}- `t-4` "Old claim" — claimed 9h ago, node `node-2` \(threshold 4h, from claimedAt\)\./,
    );
    assert.match(md, /- \*\*expired_claims \(1\)\*\*/);
    assert.match(
      md,
      / {2}- claim `c-9` on branch `feat\/y`, 1 file\(s\) — claim expired 0\.25h ago but still served as active; release it\./,
    );
    assert.match(md, /- \*\*offline_node_claims \(1\)\*\*/);
    assert.match(
      md,
      / {2}- claim `c-7` on branch `feat\/z`, 2 file\(s\) — holder node last seen 1\.5h ago \(> 0\.5h threshold\); release the claim or revive the node\./,
    );
    // The healthy project gets no findings section.
    assert.doesNotMatch(md, /### `p2`/);
  });

  test('renders a note for skipped claim checks and an overall footer', () => {
    const md = formatMarkdownReport(reportFixture());
    assert.match(
      md,
      /_Note: file-claim checks unavailable for 1 project\(s\) \(no claims endpoint\)\._/,
    );
    assert.match(
      md,
      /\*\*Overall: needs attention\*\* — 2 project\(s\): 1 healthy, 1 needing attention; 4 finding\(s\)\.\n?$/,
    );
  });

  test('a fully healthy report has no findings section', () => {
    const report = reportFixture();
    report.projects = [report.projects[1]];
    report.projectsAudited = 1;
    report.totals = {
      ...report.totals,
      projects: 1,
      healthy: 1,
      needsAttention: 0,
      findings: 0,
    };
    report.status = 'healthy';
    const md = formatMarkdownReport(report);
    assert.doesNotMatch(md, /## Findings/);
    assert.match(md, /\*\*Overall: healthy\*\*/);
  });

  test('an empty coordinator still renders a valid table and footer', () => {
    const md = formatMarkdownReport({
      generatedAt: '2026-12-28T12:00:00.000Z',
      staleHours: 4,
      nodeStaleHours: 0.5,
      projectsAudited: 0,
      projects: [],
      totals: { projects: 0, healthy: 0, needsAttention: 0, findings: 0 },
      status: 'healthy',
    });
    assert.match(md, /0 project\(s\) audited/);
    assert.match(md, /\| Project \| Tasks \| Decisions \| Claims \| Findings \| Status \|/);
    assert.doesNotMatch(md, /## Findings/);
    assert.match(md, /\*\*Overall: healthy\*\* — 0 project\(s\): 0 healthy, 0 needing attention/);
  });

  test('untrusted pipes and backticks are escaped in markdown', () => {
    const report = reportFixture();
    const evilCounts = {
      ...report.projects[1].counts,
      tasks: 1,
      claimedTasks: 1,
      staleClaimedTasks: 1,
      expiredLeaseTasks: 1,
      findings: 1,
    };
    const evilFindings = {
      ...report.projects[1].findings,
      staleClaimedTasks: [{ ...expiredLeaseFinding, taskId: 't-evil', title: 'Fix | `pipes`' }],
      expiredLeaseTasks: [{ ...expiredLeaseFinding, taskId: 't-evil', title: 'Fix | `pipes`' }],
    };
    report.projects = [
      {
        ...report.projects[1],
        projectId: 'p9',
        projectName: 'Alpha | `Bo',
        counts: evilCounts,
        findings: evilFindings,
        status: 'needs_attention',
      },
    ];
    report.projectsAudited = 1;
    report.status = 'needs_attention';
    const md = formatMarkdownReport(report);
    // Project name: pipe escaped, backticks neutralized.
    assert.ok(md.includes("`p9` (Alpha \\| 'Bo)"));
    assert.doesNotMatch(md, /`Bo/);
    // Task title: same treatment inside a finding line.
    assert.match(md, /`t-evil` "Fix \\| 'pipes'" — lease expired 0\.5h ago/);
  });
});

// ---------------------------------------------------------------------------
// CLI --help and usage errors (no network)
// ---------------------------------------------------------------------------

describe('CLI --help and usage errors', () => {
  test('--help prints usage and exits 0', () => {
    const run = runCli(['--help']);
    assert.equal(run.code, 0);
    assert.match(run.stdout, /Usage:/);
    assert.match(run.stdout, /audit-records\.mjs/);
    assert.match(run.stdout, /--project/);
    assert.match(run.stdout, /--stale-hours/);
    assert.match(run.stdout, /--node-stale-hours/);
    assert.match(run.stdout, /--format/);
    assert.match(run.stdout, /--json/);
    assert.match(run.stdout, /--config/);
    assert.match(run.stdout, /expired_lease_tasks/);
    assert.match(run.stdout, /legacy_unleased_stale_tasks/);
    assert.match(run.stdout, /completed_missing_pr/);
    assert.match(run.stdout, /unlinked_tasks/);
    assert.match(run.stdout, /open_decisions_without_evidence/);
    assert.match(run.stdout, /expired_claims/);
    assert.match(run.stdout, /offline_node_claims/);
    assert.equal(run.stderr, '');
  });

  test('-h prints usage and exits 0', () => {
    const run = runCli(['-h']);
    assert.equal(run.code, 0);
    assert.match(run.stdout, /Usage:/);
  });

  test('unknown option exits 2 with the usage error', () => {
    const run = runCli(['--bogus']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /Unknown option: --bogus/);
    assert.match(run.stderr, /Usage:/);
  });

  test('invalid --stale-hours exits 2 without any request', () => {
    const run = runCli(['--stale-hours', 'abc']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /Invalid --stale-hours/);
  });

  test('invalid --node-stale-hours exits 2 without any request', () => {
    const run = runCli(['--node-stale-hours', 'abc']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /Invalid --node-stale-hours/);
  });

  test('invalid --format exits 2 without any request', () => {
    const run = runCli(['--format', 'yaml']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /Invalid --format/);
  });

  test('--project all combined with a project exits 2', () => {
    const run = runCli(['--project', 'all', '--project', 'p1']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /--project "all" cannot be combined/);
  });

  test('missing value exits 2', () => {
    const run = runCli(['--project']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /Missing value for --project/);
  });
});

// ---------------------------------------------------------------------------
// CLI end-to-end against a fake LAN coordinator (read-only GET routes)
// ---------------------------------------------------------------------------

/**
 * Start a throwaway HTTP coordinator on 127.0.0.1 and run the CLI
 * against it via a temp node config. `routes` maps pathname to either a
 * JSON body (responded 200) or { __status, body } for errors. The
 * callback receives { configPath, requests } where requests records
 * { path, auth } for every request the audit made.
 */
async function withFakeCoordinator(routes, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ path: url.pathname, auth: req.headers.authorization ?? null });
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
  const dir = mkdtempSync(path.join(tmpdir(), 'im-audit-cli-'));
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

/** ISO timestamp `offsetHours` from the real wall clock (CLI runs live). */
const liveIso = (offsetHours) => new Date(Date.now() + offsetHours * HOUR_MS).toISOString();

function fakeTaskContext(projectId, taskId, links) {
  return {
    projectId,
    taskId,
    task: { id: taskId },
    links: {
      outcomeIds: ['OUT-1'],
      decisionIds: [],
      meansKeys: [],
      evidenceIds: [],
      pullRequests: [],
      codePaths: [],
      intentLabel: null,
      version: 1,
      updatedAt: '2026-12-21T12:00:00.000Z',
      updatedBy: 'node-1',
      ...links,
    },
  };
}

/**
 * Read-only routes emulating the LAN coordinator for two projects:
 *   p1 (Alpha): expired lease + live lease + legacy stale claim +
 *              completed-without-PR task, plus claims held by a silent
 *              node, a revoked node, an unknown node, and one claim
 *              already past its TTL.
 *   p2 (Beta):  healthy.
 */
function fakeCoordinatorRoutes() {
  const p1Tasks = [
    {
      id: 't-lease-exp',
      taskId: 't-lease-exp',
      projectId: 'p1',
      title: 'Expired lease',
      description: null,
      status: 'claimed',
      resultSummary: null,
      claimedAt: liveIso(-1),
      completedAt: null,
      leaseMs: 1_800_000,
      leaseExpiresAt: liveIso(-0.5),
      stale: true,
      assignedNodeId: 'node-fresh',
      assignedAgent: 'claude',
      updatedAt: liveIso(-1),
      createdAt: liveIso(-30),
      priority: 0,
      requiredCapabilities: [],
      requiredAgent: null,
      filesHint: [],
      intentId: null,
      version: 3,
      createdBy: 'seed',
    },
    {
      id: 't-lease-live',
      taskId: 't-lease-live',
      projectId: 'p1',
      title: 'Live lease',
      description: null,
      status: 'claimed',
      resultSummary: null,
      claimedAt: liveIso(-2),
      completedAt: null,
      leaseMs: 1_800_000,
      leaseExpiresAt: liveIso(0.5),
      stale: false,
      assignedNodeId: 'node-fresh',
      assignedAgent: null,
      updatedAt: liveIso(-0.1),
      createdAt: liveIso(-30),
      priority: 0,
      requiredCapabilities: [],
      requiredAgent: null,
      filesHint: [],
      intentId: null,
      version: 3,
      createdBy: 'seed',
    },
    {
      id: 't-legacy-stale',
      taskId: 't-legacy-stale',
      projectId: 'p1',
      title: 'Legacy stale claim',
      description: null,
      status: 'claimed',
      resultSummary: null,
      claimedAt: liveIso(-6),
      completedAt: null,
      leaseMs: null,
      leaseExpiresAt: null,
      stale: true,
      assignedNodeId: 'node-fresh',
      assignedAgent: null,
      updatedAt: liveIso(-6),
      createdAt: liveIso(-30),
      priority: 0,
      requiredCapabilities: [],
      requiredAgent: null,
      filesHint: [],
      intentId: null,
      version: 2,
      createdBy: 'seed',
    },
    {
      id: 't-done-nopr',
      taskId: 't-done-nopr',
      projectId: 'p1',
      title: 'Completed without PR',
      description: null,
      status: 'completed',
      resultSummary: 'done manually',
      claimedAt: liveIso(-3),
      completedAt: liveIso(-2),
      leaseMs: null,
      leaseExpiresAt: null,
      stale: false,
      assignedNodeId: 'node-fresh',
      assignedAgent: null,
      updatedAt: liveIso(-2),
      createdAt: liveIso(-30),
      priority: 0,
      requiredCapabilities: [],
      requiredAgent: null,
      filesHint: [],
      intentId: null,
      version: 4,
      createdBy: 'seed',
    },
    {
      id: 't-open',
      taskId: 't-open',
      projectId: 'p1',
      title: 'Open task',
      description: null,
      status: 'open',
      resultSummary: null,
      claimedAt: null,
      completedAt: null,
      leaseMs: null,
      leaseExpiresAt: null,
      stale: false,
      assignedNodeId: null,
      assignedAgent: null,
      updatedAt: liveIso(-24),
      createdAt: liveIso(-30),
      priority: 0,
      requiredCapabilities: [],
      requiredAgent: null,
      filesHint: [],
      intentId: null,
      version: 1,
      createdBy: 'seed',
    },
  ];
  const p1Claims = [
    {
      id: 'c-offline',
      claimId: 'c-offline',
      projectId: 'p1',
      nodeId: 'node-silent',
      agentId: 'agent-1',
      worktree: '/wt/agent-1',
      branch: 'feat/silent',
      files: ['src/silent.ts'],
      status: 'active',
      version: 1,
      ttlMs: 900_000,
      createdAt: liveIso(-3),
      updatedAt: liveIso(-3),
      expiresAt: liveIso(0.25),
    },
    {
      id: 'c-revoked',
      claimId: 'c-revoked',
      projectId: 'p1',
      nodeId: 'node-revoked',
      agentId: 'agent-2',
      worktree: '/wt/agent-2',
      branch: 'feat/revoked',
      files: ['src/revoked.ts'],
      status: 'active',
      version: 1,
      ttlMs: 900_000,
      createdAt: liveIso(-1),
      updatedAt: liveIso(-1),
      expiresAt: liveIso(0.25),
    },
    {
      id: 'c-unknown',
      claimId: 'c-unknown',
      projectId: 'p1',
      nodeId: 'node-gone',
      agentId: 'agent-3',
      worktree: '/wt/agent-3',
      branch: 'feat/unknown',
      files: ['src/unknown.ts'],
      status: 'active',
      version: 1,
      ttlMs: 900_000,
      createdAt: liveIso(-1),
      updatedAt: liveIso(-1),
      expiresAt: liveIso(0.25),
    },
    {
      id: 'c-fresh',
      claimId: 'c-fresh',
      projectId: 'p1',
      nodeId: 'node-fresh',
      agentId: 'agent-4',
      worktree: '/wt/agent-4',
      branch: 'feat/fresh',
      files: ['src/fresh.ts'],
      status: 'active',
      version: 1,
      ttlMs: 900_000,
      createdAt: liveIso(-0.1),
      updatedAt: liveIso(-0.1),
      expiresAt: liveIso(0.25),
    },
    {
      // Served as active even though its TTL lapsed — the audit should
      // flag it defensively.
      id: 'c-expired',
      claimId: 'c-expired',
      projectId: 'p1',
      nodeId: 'node-fresh',
      agentId: 'agent-5',
      worktree: '/wt/agent-5',
      branch: 'feat/expired',
      files: ['src/expired.ts'],
      status: 'active',
      version: 1,
      ttlMs: 900_000,
      createdAt: liveIso(-1),
      updatedAt: liveIso(-1),
      expiresAt: liveIso(-0.25),
    },
  ];
  const routes = {
    '/api/lan/projects': {
      projects: [
        { id: 'p1', projectId: 'p1', name: 'Alpha', createdAt: 'x', updatedAt: 'x', seq: 1 },
        { id: 'p2', projectId: 'p2', name: 'Beta', createdAt: 'x', updatedAt: 'x', seq: 1 },
      ],
    },
    '/api/lan/nodes': {
      nodes: [
        {
          nodeId: 'node-fresh',
          id: 'node-fresh',
          nodeName: 'node-fresh',
          name: 'node-fresh',
          hostname: 'mac-a.local',
          platform: 'darwin',
          arch: 'arm64',
          agents: [],
          role: 'worker',
          createdAt: liveIso(-48),
          lastSeenAt: liveIso(-0.05),
          revoked: false,
        },
        {
          nodeId: 'node-silent',
          id: 'node-silent',
          nodeName: 'node-silent',
          name: 'node-silent',
          hostname: 'mac-b.local',
          platform: 'darwin',
          arch: 'arm64',
          agents: [],
          role: 'worker',
          createdAt: liveIso(-48),
          lastSeenAt: liveIso(-3),
          revoked: false,
        },
        {
          nodeId: 'node-revoked',
          id: 'node-revoked',
          nodeName: 'node-revoked',
          name: 'node-revoked',
          hostname: 'mac-c.local',
          platform: 'darwin',
          arch: 'arm64',
          agents: [],
          role: 'worker',
          createdAt: liveIso(-48),
          lastSeenAt: liveIso(-0.05),
          revoked: true,
        },
      ],
    },
    '/api/lan/projects/p1/tasks': { tasks: p1Tasks, projectId: 'p1' },
    '/api/lan/projects/p1/tasks/t-lease-exp/context': fakeTaskContext('p1', 't-lease-exp'),
    '/api/lan/projects/p1/tasks/t-lease-live/context': fakeTaskContext('p1', 't-lease-live'),
    '/api/lan/projects/p1/tasks/t-legacy-stale/context': fakeTaskContext('p1', 't-legacy-stale'),
    '/api/lan/projects/p1/tasks/t-done-nopr/context': fakeTaskContext('p1', 't-done-nopr'),
    '/api/lan/projects/p1/tasks/t-open/context': fakeTaskContext('p1', 't-open'),
    '/api/lan/projects/p1/claims': { claims: p1Claims, projectId: 'p1' },
    '/api/lan/projects/p1/model': {
      __status: 404,
      body: { error: 'MODEL_NOT_CONFIGURED', message: 'Model store is not configured' },
    },
    '/api/lan/projects/p2/tasks': { tasks: [], projectId: 'p2' },
    '/api/lan/projects/p2/claims': {
      __status: 404,
      body: { error: 'NOT_FOUND', message: 'Route not found' },
    },
    '/api/lan/projects/p2/model': {
      __status: 404,
      body: { error: 'MODEL_NOT_CONFIGURED', message: 'Model store is not configured' },
    },
  };
  return routes;
}

describe('CLI audit against a fake coordinator', () => {
  test('markdown format renders the full audit, claims included', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'markdown']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      assert.match(run.stdout, /^# LAN records audit\n/);
      assert.match(
        run.stdout,
        /\| Project \| Tasks \| Decisions \| Claims \| Findings \| Status \|/,
      );
      assert.match(
        run.stdout,
        /\| `p1` \(Alpha\) \| 5 \(3 claimed, 1 completed\) \| 0 \| 5 active \| 7 \|/,
      );
      assert.match(
        run.stdout,
        /\| `p2` \(Beta\) \| 0 \(0 claimed, 0 completed\) \| 0 \| — \| 0 \| healthy \|/,
      );
      assert.match(run.stdout, /- \*\*expired_lease_tasks \(1\)\*\*/);
      assert.match(run.stdout, /`t-lease-exp` "Expired lease" — lease expired/);
      assert.match(run.stdout, /- \*\*legacy_unleased_stale_tasks \(1\)\*\*/);
      assert.match(run.stdout, /`t-legacy-stale` "Legacy stale claim" — claimed/);
      assert.match(run.stdout, /- \*\*completed_missing_pr \(1\)\*\*/);
      assert.match(run.stdout, /- \*\*expired_claims \(1\)\*\*/);
      assert.match(run.stdout, /claim `c-expired` on branch `feat\/expired`/);
      assert.match(run.stdout, /- \*\*offline_node_claims \(3\)\*\*/);
      assert.match(run.stdout, /claim `c-offline` on branch `feat\/silent`, 1 file\(s\)/);
      assert.match(run.stdout, /holder node last seen/);
      assert.match(run.stdout, /_Note: file-claim checks unavailable for 1 project\(s\)/);
      assert.match(run.stdout, /\*\*Overall: needs attention\*\*/);
    });
  });

  test('json format reports lease, legacy, and claim counts', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'json']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      const report = JSON.parse(run.stdout);
      assert.equal(report.projectsAudited, 2);
      assert.equal(report.staleHours, 4);
      assert.equal(report.nodeStaleHours, 0.5);
      assert.equal(report.status, 'needs_attention');
      const p1 = report.projects.find((audit) => audit.projectId === 'p1');
      assert.equal(p1.projectName, 'Alpha');
      assert.equal(p1.modelConfigured, false);
      assert.equal(p1.claimsChecked, true);
      assert.equal(p1.nodesChecked, true);
      assert.equal(p1.counts.tasks, 5);
      assert.equal(p1.counts.claimedTasks, 3);
      assert.equal(p1.counts.expiredLeaseTasks, 1);
      assert.equal(p1.counts.legacyUnleasedStaleTasks, 1);
      assert.equal(p1.counts.staleClaimedTasks, 2);
      assert.equal(p1.counts.completedMissingPr, 1);
      assert.equal(p1.counts.claims, 5);
      assert.equal(p1.counts.expiredClaims, 1);
      assert.equal(p1.counts.offlineNodeClaims, 3);
      assert.equal(p1.counts.findings, 7);
      assert.equal(p1.status, 'needs_attention');
      const expiredLease = p1.findings.expiredLeaseTasks[0];
      assert.equal(expiredLease.kind, 'expired_lease_tasks');
      assert.equal(expiredLease.taskId, 't-lease-exp');
      assert.equal(expiredLease.leaseMs, 1_800_000);
      assert.ok(typeof expiredLease.leaseExpiresAt === 'string');
      assert.ok(expiredLease.overdueHours > 0 && expiredLease.overdueHours < 1);
      const legacy = p1.findings.legacyUnleasedStaleTasks[0];
      assert.equal(legacy.kind, 'legacy_unleased_stale_tasks');
      assert.equal(legacy.taskId, 't-legacy-stale');
      assert.ok(legacy.ageHours > 4);
      assert.deepEqual(p1.findings.offlineNodeClaims.map((finding) => finding.claimId).sort(), [
        'c-offline',
        'c-revoked',
        'c-unknown',
      ]);
      const p2 = report.projects.find((audit) => audit.projectId === 'p2');
      assert.equal(p2.claimsChecked, false);
      assert.equal(p2.nodesChecked, true);
      assert.equal(p2.counts.claims, 0);
      assert.equal(p2.status, 'healthy');
      assert.equal(report.totals.findings, 7);
      assert.equal(report.totals.expiredLeaseTasks, 1);
      assert.equal(report.totals.legacyUnleasedStaleTasks, 1);
      assert.equal(report.totals.expiredClaims, 1);
      assert.equal(report.totals.offlineNodeClaims, 3);
    });
  });

  test('text format mentions both stale-claim kinds and claim findings', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath]);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      assert.match(
        run.stdout,
        /LAN records audit — 2 project\(s\), stale threshold 4h, node-stale threshold 0\.5h/,
      );
      assert.match(run.stdout, /Project p1 \(Alpha\)/);
      assert.match(run.stdout, /expired_lease_tasks \(1\):/);
      assert.match(run.stdout, /t-lease-exp \[claimed\] lease expired/);
      assert.match(run.stdout, /legacy_unleased_stale_tasks \(1\):/);
      assert.match(run.stdout, /t-legacy-stale \[claimed\] age/);
      assert.match(run.stdout, /expired_claims \(1\):/);
      assert.match(run.stdout, /offline_node_claims \(3\):/);
      assert.match(run.stdout, /active file claims: 5 \(expired 1, offline-node 3\)/);
      assert.match(run.stdout, /file claims: not supported on this coordinator/);
      assert.match(run.stdout, /Overall: NEEDS ATTENTION/);
    });
  });

  test('--project filters by id and by name (repeatable and comma-separated)', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const byName = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'Beta',
        '--format',
        'json',
      ]);
      assert.equal(byName.code, 0);
      const byNameReport = JSON.parse(byName.stdout);
      assert.equal(byNameReport.projectsAudited, 1);
      assert.equal(byNameReport.projects[0].projectId, 'p2');

      const repeated = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p1',
        '--project',
        'p2',
        '--format',
        'json',
      ]);
      assert.equal(repeated.code, 0);
      const repeatedReport = JSON.parse(repeated.stdout);
      assert.equal(repeatedReport.projectsAudited, 2);

      const comma = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'Alpha,p2',
        '--format',
        'json',
      ]);
      assert.equal(comma.code, 0);
      const commaReport = JSON.parse(comma.stdout);
      assert.equal(commaReport.projectsAudited, 2);
      assert.deepEqual(
        commaReport.projects.map((audit) => audit.projectId),
        ['p1', 'p2'],
      );

      // Duplicate refs resolve to one audit.
      const deduped = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p1',
        '--project',
        'Alpha',
        '--format',
        'json',
      ]);
      assert.equal(deduped.code, 0);
      const dedupedReport = JSON.parse(deduped.stdout);
      assert.equal(dedupedReport.projectsAudited, 1);
      assert.equal(dedupedReport.projects[0].projectId, 'p1');

      // "all" is the default selection.
      const all = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'all',
        '--format',
        'json',
      ]);
      assert.equal(all.code, 0);
      assert.equal(JSON.parse(all.stdout).projectsAudited, 2);
    });
  });

  test('unknown project exits 1 and lists known projects', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--project', 'nope']);
      assert.equal(run.code, 1);
      assert.match(run.stderr, /Project\(s\) not found on coordinator/);
      assert.match(run.stderr, /nope/);
      assert.match(run.stderr, /p1 \(Alpha\), p2 \(Beta\)/);

      const partial = await runCliAsync(['--config', configPath, '--project', 'p1,also-missing']);
      assert.equal(partial.code, 1);
      assert.match(partial.stderr, /also-missing/);
    });
  });

  test('requests carry the node bearer token from the config', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath, requests }) => {
      const run = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p2',
        '--format',
        'json',
      ]);
      assert.equal(run.code, 0);
      const projectsRequest = requests.find((request) => request.path === '/api/lan/projects');
      assert.ok(projectsRequest !== undefined);
      assert.equal(projectsRequest.auth, 'Bearer test-token');
    });
  });

  test('missing /api/lan/nodes skips node-freshness checks but keeps expiry checks', async () => {
    const routes = fakeCoordinatorRoutes();
    delete routes['/api/lan/nodes'];
    await withFakeCoordinator(routes, async ({ configPath }) => {
      const run = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p1',
        '--format',
        'json',
      ]);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      assert.match(run.stderr, /\/api\/lan\/nodes unavailable on this coordinator/);
      assert.match(run.stderr, /offline-node claim checks skipped/);
      const report = JSON.parse(run.stdout);
      const p1 = report.projects[0];
      assert.equal(p1.nodesChecked, false);
      assert.equal(p1.claimsChecked, true);
      assert.equal(p1.counts.offlineNodeClaims, 0);
      assert.equal(p1.counts.expiredClaims, 1);
    });
  });

  test('missing claims endpoint skips claim checks per project', async () => {
    const routes = fakeCoordinatorRoutes();
    delete routes['/api/lan/projects/p1/claims'];
    await withFakeCoordinator(routes, async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--format', 'json']);
      assert.equal(run.code, 0, `stderr: ${run.stderr}`);
      const report = JSON.parse(run.stdout);
      for (const audit of report.projects) {
        assert.equal(audit.claimsChecked, false);
        assert.equal(audit.counts.claims, 0);
        assert.equal(audit.counts.expiredClaims, 0);
        assert.equal(audit.counts.offlineNodeClaims, 0);
      }
      assert.equal(report.totals.findings, 3);
    });
  });

  test('--node-stale-hours reaches the claim holder checks', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const strict = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p1',
        '--node-stale-hours',
        '0.01',
        '--format',
        'json',
      ]);
      assert.equal(strict.code, 0);
      const strictReport = JSON.parse(strict.stdout);
      // node-fresh is 0.05h stale under a 0.01h threshold.
      assert.ok(strictReport.projects[0].counts.offlineNodeClaims >= 4);

      const relaxed = await runCliAsync([
        '--config',
        configPath,
        '--project',
        'p1',
        '--node-stale-hours',
        '48',
        '--format',
        'json',
      ]);
      assert.equal(relaxed.code, 0);
      const relaxedReport = JSON.parse(relaxed.stdout);
      // Only the revoked and unknown holders remain.
      assert.equal(relaxedReport.projects[0].counts.offlineNodeClaims, 2);
      assert.equal(relaxedReport.nodeStaleHours, 48);
    });
  });

  test('--json remains a shorthand for --format json', async () => {
    await withFakeCoordinator(fakeCoordinatorRoutes(), async ({ configPath }) => {
      const run = await runCliAsync(['--config', configPath, '--project', 'p2', '--json']);
      assert.equal(run.code, 0);
      const report = JSON.parse(run.stdout);
      assert.equal(report.projectsAudited, 1);
    });
  });
});
