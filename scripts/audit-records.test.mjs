import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  auditProjectRecords,
  base64UrlToBuffer,
  certPemToDer,
  computeCertFingerprintSha256,
  DEFAULT_STALE_HOURS,
  derToCertPem,
  extractGithubPullRequestUrls,
  parseAuditArgs,
} from './audit-records.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(scriptsDir, 'audit-records.mjs');

const NOW_MS = Date.parse('2026-12-28T12:00:00.000Z');
const HOUR_MS = 3_600_000;

const iso = (ms) => new Date(ms).toISOString();
const hoursAgoIso = (hours) => iso(NOW_MS - hours * HOUR_MS);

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

// ---------------------------------------------------------------------------
// stale_claimed_tasks
// ---------------------------------------------------------------------------

describe('auditProjectRecords: stale_claimed_tasks', () => {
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
    assert.equal(result.findings.staleClaimedTasks.length, 1);
    const finding = result.findings.staleClaimedTasks[0];
    assert.equal(finding.kind, 'stale_claimed_tasks');
    assert.equal(finding.taskId, 't-stale');
    assert.equal(finding.title, 'Slow task');
    assert.equal(finding.status, 'claimed');
    assert.equal(finding.assignedNodeId, 'node-9');
    assert.equal(finding.stalenessField, 'claimedAt');
    assert.equal(finding.ageHours, 6);
    assert.equal(finding.staleHours, DEFAULT_STALE_HOURS);
    assert.match(finding.detail, /claimed 6h ago by node-9 \(threshold 4h, from claimedAt\)/);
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
    assert.equal(result.counts.staleClaimedTasks, 1);
    const finding = result.findings.staleClaimedTasks[0];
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
    assert.equal(result.counts.staleClaimedTasks, 1);
    assert.equal(result.findings.staleClaimedTasks[0].stalenessField, 'updatedAt');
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

  test('only claimed tasks are considered', () => {
    const result = audit({
      tasks: [
        makeTask({
          id: 't-open',
          status: 'open',
          claimedAt: hoursAgoIso(30),
          updatedAt: hoursAgoIso(30),
        }),
        makeTask({
          id: 't-done',
          status: 'completed',
          claimedAt: hoursAgoIso(30),
          updatedAt: hoursAgoIso(30),
        }),
        makeTask({
          id: 't-failed',
          status: 'failed',
          claimedAt: hoursAgoIso(30),
          updatedAt: hoursAgoIso(30),
        }),
      ],
      taskContexts: {
        't-open': makeContext('t-open'),
        't-done': makeContext('t-done'),
        't-failed': makeContext('t-failed'),
      },
    });
    assert.equal(result.counts.claimedTasks, 0);
    assert.equal(result.counts.staleClaimedTasks, 0);
  });

  test('custom staleHours changes detection', () => {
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
    assert.equal(tight.counts.staleClaimedTasks, 1);
    assert.equal(tight.findings.staleClaimedTasks[0].staleHours, 1);
    assert.match(tight.findings.staleClaimedTasks[0].detail, /threshold 1h/);
    const loose = audit({ tasks, taskContexts, staleHours: 12 });
    assert.equal(loose.counts.staleClaimedTasks, 0);
    const fractional = audit({ tasks, taskContexts, staleHours: 1.5 });
    assert.equal(fractional.counts.staleClaimedTasks, 1);
    assert.equal(fractional.staleHours, 1.5);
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
  test('a fully consistent project is healthy', () => {
    const result = audit({
      tasks: [
        makeTask({ id: 't-open', status: 'open' }),
        makeTask({
          id: 't-claimed',
          status: 'claimed',
          claimedAt: hoursAgoIso(1),
          updatedAt: hoursAgoIso(1),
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
        't-claimed': makeContext('t-claimed'),
        't-done': makeContext('t-done', {
          pullRequests: ['https://github.com/simnova/OpenClinXR/pull/123'],
        }),
      },
      decisions: [makeDecision({ id: 'D-1', status: 'open' })],
      evidence: [makeEvidence({ id: 'ev-1', targetType: 'decision', targetId: 'D-1' })],
    });
    assert.equal(result.status, 'healthy');
    assert.equal(result.counts.findings, 0);
    assert.deepEqual(result.findings.staleClaimedTasks, []);
    assert.deepEqual(result.findings.completedMissingPr, []);
    assert.deepEqual(result.findings.unlinkedTasks, []);
    assert.deepEqual(result.findings.openDecisionsWithoutEvidence, []);
    assert.deepEqual(result.counts, {
      tasks: 3,
      claimedTasks: 1,
      completedTasks: 1,
      decisions: 1,
      openProvisionalDecisions: 1,
      evidence: 1,
      staleClaimedTasks: 0,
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

  test('defaults: staleHours default of 4 and generatedAt from nowMs', () => {
    const result = audit({});
    assert.equal(DEFAULT_STALE_HOURS, 4);
    assert.equal(result.staleHours, 4);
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
    assert.equal(result.counts.completedMissingPr, 1);
    assert.equal(result.counts.unlinkedTasks, 1);
    assert.equal(result.counts.openDecisionsWithoutEvidence, 1);
    assert.equal(result.counts.findings, 4);
    assert.equal(result.status, 'needs_attention');
    assert.equal(result.findings.staleClaimedTasks[0].taskId, 't-stale');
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
  test('defaults: project undefined (all), staleHours 4, no json, no help', () => {
    const parsed = parseAuditArgs([]);
    assert.equal(parsed.project, undefined);
    assert.equal(parsed.staleHours, 4);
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
      project: 'p1',
      staleHours: 2,
      json: false,
      help: false,
    });
    const inline = parseAuditArgs(['--project=all', '--stale-hours=2.5', '--json']);
    assert.equal(inline.project, 'all');
    assert.equal(inline.staleHours, 2.5);
    assert.equal(inline.json, true);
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

  test('--json=false disables json', () => {
    assert.equal(parseAuditArgs(['--json=false']).json, false);
  });

  test('help flags', () => {
    assert.equal(parseAuditArgs(['-h']).help, true);
    assert.equal(parseAuditArgs(['--help']).help, true);
  });

  test('rejects unknown options', () => {
    assert.throws(() => parseAuditArgs(['--bogus']), /Unknown option: --bogus/);
  });

  test('rejects unexpected positional arguments', () => {
    assert.throws(() => parseAuditArgs(['projects']), /Unexpected argument: projects/);
  });

  test('rejects missing values', () => {
    assert.throws(() => parseAuditArgs(['--project']), /Missing value for --project/);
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
    assert.match(run.stdout, /--config/);
    assert.match(run.stdout, /stale_claimed_tasks/);
    assert.match(run.stdout, /completed_missing_pr/);
    assert.match(run.stdout, /unlinked_tasks/);
    assert.match(run.stdout, /open_decisions_without_evidence/);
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

  test('missing value exits 2', () => {
    const run = runCli(['--project']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /Missing value for --project/);
  });
});
