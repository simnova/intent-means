#!/usr/bin/env node
/**
 * IntentMeans LAN records auditor (task_72a5214d8a9f949cf691c5c6, O-UX-EVOLUTIONARY).
 *
 * Standalone, read-only audit of one or all projects on a LAN
 * coordinator. It never mutates approved intents or any server state:
 * every request is a GET against the read-only LAN endpoints documented
 * in docs/lan-full-model.md and scripts/lan-client.mjs:
 *
 *   GET /api/lan/projects
 *   GET /api/lan/nodes
 *   GET /api/lan/projects/:p/tasks
 *   GET /api/lan/projects/:p/tasks/:taskId/context
 *   GET /api/lan/projects/:p/claims
 *   GET /api/lan/projects/:p/model
 *   GET /api/lan/projects/:p/model/means
 *   GET /api/lan/projects/:p/model/evidence
 *
 * Findings:
 *   expired_lease_tasks            claimed tasks whose leaseExpiresAt
 *                                  (lease-backed claim, PR #41) is in the
 *                                  past: the claim is dead and the task can
 *                                  be reclaimed, no matter how recently it
 *                                  was claimed
 *   legacy_unleased_stale_tasks    claimed tasks with no leaseExpiresAt
 *                                  (claimed before leases were stored)
 *                                  whose claimedAt/updatedAt is older than
 *                                  --stale-hours (default 4)
 *   expired_claims                 file claims served as active although
 *                                  their expiresAt is in the past (or
 *                                  missing/unparseable)
 *   offline_node_claims            active file claims held by nodes that
 *                                  are revoked, unknown to the
 *                                  coordinator, or whose lastSeenAt is
 *                                  older than --node-stale-hours
 *   completed_missing_pr           completed tasks with no PR links in
 *                                  taskContext.links.pullRequests and
 *                                  no GitHub PR URL in resultSummary
 *   unlinked_tasks                 tasks with no outcomeIds linked
 *   open_decisions_without_evidence  open/revisit_flagged provisional
 *                                  decisions with zero linked evidence
 *                                  records (decision- or
 *                                  contender-targeted)
 *
 * The analysis core (auditProjectRecords) is a pure function over plain
 * JSON shapes so unit tests run deterministically without a network.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_STALE_HOURS = 4;
export const DEFAULT_NODE_STALE_HOURS = 0.5;

const HOUR_MS = 3_600_000;
const OPEN_PROVISIONAL_DECISION_STATUSES = new Set(['open', 'revisit_flagged']);
const GITHUB_PR_PATTERN = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const USAGE = `Usage:
  node scripts/audit-records.mjs [options]

Audit task/decision/evidence/claim records on a LAN coordinator using
only read-only endpoints. Never mutates approved intents or server state.

Findings:
  expired_lease_tasks            Claimed tasks whose leaseExpiresAt is in
                                  the past: the claim is dead and the task
                                  can be reclaimed, regardless of
                                  claimedAt age.
  legacy_unleased_stale_tasks    Claimed tasks without a lease (claimed
                                  before leases were stored) whose
                                  claimedAt/updatedAt is older than
                                  --stale-hours (default 4).
  expired_claims                 File claims served as active although
                                  their expiresAt is in the past or
                                  unparseable.
  offline_node_claims            Active file claims held by nodes that are
                                  revoked, unknown to the coordinator, or
                                  whose lastSeenAt is older than
                                  --node-stale-hours (default 0.5).
  completed_missing_pr           Completed tasks with no PR links in
                                  taskContext.links.pullRequests and no
                                  GitHub PR URL in resultSummary.
  unlinked_tasks                 Tasks with no outcomeIds linked.
  open_decisions_without_evidence  Open/revisit_flagged provisional
                                  decisions with zero linked evidence
                                  records (decision- or
                                  contender-targeted).

Options:
  --config <path>       Node config file written by scripts/lan-join.mjs
                        (default ~/.intentmeans/lan-node.json).
  --server <url>        Coordinator URL override (default from config).
  --tls-cert <value>    Pinned TLS certificate: PEM text, a PEM file path,
                        or compact base64url DER (default: tlsCertPem saved
                        in the node config by lan-join).
  --tls-pin <fp>        TLS certificate SHA-256 fingerprint cross-check
                        (sha256:<64 hex>).
  --project <id-or-name>
                        Project id or name to audit. Repeat the flag or
                        pass a comma-separated list to audit a subset;
                        "all" (the default) audits every project.
  --stale-hours <n>     Stale threshold for legacy unleased claimed tasks,
                        in hours (default 4; fractions allowed).
  --node-stale-hours <n>
                        Hours after a node's last heartbeat before it is
                        considered offline for claim checks (default
                        0.5; fractions allowed).
  --format <fmt>        Output format: text (default), markdown, or json.
                        Takes precedence over --json.
  --json                Shorthand for --format json.
  -h, --help            Show this help.

Exit codes:
  0  audit completed (see "status" in the output)
  1  request/config error
  2  usage error`;

// ---------------------------------------------------------------------------
// Small shared helpers (pure; exported where tests use them)
// ---------------------------------------------------------------------------

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asStringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
}

function toEpochMs(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Unique GitHub pull-request URLs (`https://github.com/<o>/<r>/pull/<n>`)
 * found in the given texts. Mirrors the kernel helper of the same name so
 * resultSummary PR detection matches what the coordinator stores.
 */
export function extractGithubPullRequestUrls(...texts) {
  const found = [];
  const seen = new Set();
  for (const text of texts) {
    if (typeof text !== 'string' || text === '') {
      continue;
    }
    for (const match of text.matchAll(GITHUB_PR_PATTERN)) {
      const url = match[0];
      if (!seen.has(url)) {
        seen.add(url);
        found.push(url);
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// TLS certificate helpers (pure; exported for tests)
// ---------------------------------------------------------------------------

/** Decode compact base64url (no padding) into a Buffer. */
export function base64UrlToBuffer(input) {
  let normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) {
    normalized += '=';
  }
  return Buffer.from(normalized, 'base64');
}

/** Extract the DER bytes from a PEM certificate (whitespace tolerant). */
export function certPemToDer(pem) {
  const match = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
  const body = match !== null ? match[1] : pem.replace(/-----[^-]*-----/g, '');
  return Buffer.from(body.replace(/\s+/g, ''), 'base64');
}

/** Wrap DER bytes as a canonical PEM certificate. */
export function derToCertPem(der) {
  const base64 = der.toString('base64');
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

/** SHA-256 fingerprint of a PEM certificate, as `sha256:<64 hex>`. */
export function computeCertFingerprintSha256(pem) {
  return `sha256:${createHash('sha256').update(certPemToDer(pem)).digest('hex')}`;
}

/** Normalize `sha256:<64 hex>` (case/prefix tolerant); null when invalid. */
function normalizeFingerprintSha256(raw) {
  const trimmed = raw.trim().toLowerCase();
  const hex = trimmed.startsWith('sha256:') ? trimmed.slice(7) : trimmed;
  return /^[0-9a-f]{64}$/.test(hex) ? `sha256:${hex}` : null;
}

// ---------------------------------------------------------------------------
// Pure audit core
// ---------------------------------------------------------------------------

/**
 * Audit one project's records. Pure and deterministic: no network, no
 * clock reads when nowMs is provided, no mutation of the inputs.
 *
 * Inputs (plain JSON shapes served by the LAN coordinator):
 *   projectId       LAN project id (string).
 *   tasks           LanTaskRecord[] from GET /projects/:p/tasks.
 *   taskContexts    task-context records from GET /projects/:p/tasks/:id/context,
 *                   either an object keyed by task id or an array of context
 *                   records (each carrying taskId / task.id).
 *   decisions       LanModelDecision[] from GET /projects/:p/model/means.
 *   evidence        LanModelEvidence[] from GET /projects/:p/model/evidence.
 *   claims          LanClaimRecord[] from GET /projects/:p/claims (active
 *                   file claims). Omit/undefined to skip claim checks.
 *   nodes           TeamNode[] from GET /api/lan/nodes (all team nodes,
 *                   shared across projects). Omit/undefined to skip
 *                   node-freshness checks (claim expiry checks still run
 *                   when claims are provided).
 *   nowMs           epoch milliseconds the audit runs at.
 *   staleHours      stale threshold in hours for legacy unleased claimed
 *                   tasks (default 4).
 *   nodeStaleHours  hours after lastSeenAt before a node counts as
 *                   offline for claim checks (default 0.5).
 *
 * Claimed tasks are classified by lease when the coordinator stored one
 * (PR #41): a task with leaseExpiresAt is stale exactly when
 * Date.parse(leaseExpiresAt) <= nowMs ("expired_lease_tasks"), regardless
 * of claimedAt age. Only claimed tasks with no (parseable) leaseExpiresAt
 * fall back to claimedAt/updatedAt age ("legacy_unleased_stale_tasks").
 *
 * Returns { projectId, generatedAt, staleHours, nodeStaleHours, counts,
 * claimsChecked, nodesChecked, findings, status } where status is
 * "healthy" (zero findings) or "needs_attention". findings.staleClaimedTasks
 * aggregates expiredLeaseTasks + legacyUnleasedStaleTasks for backward
 * compatibility, and counts.staleClaimedTasks remains the total of both.
 */
export function auditProjectRecords({
  projectId,
  tasks,
  taskContexts,
  decisions,
  evidence,
  claims,
  nodes,
  nowMs,
  staleHours,
  nodeStaleHours,
}) {
  const safeProjectId = typeof projectId === 'string' ? projectId : '';
  const taskList = Array.isArray(tasks) ? tasks.filter(isRecord) : [];
  const decisionList = Array.isArray(decisions) ? decisions.filter(isRecord) : [];
  const evidenceList = Array.isArray(evidence) ? evidence.filter(isRecord) : [];
  const claimList = Array.isArray(claims) ? claims.filter(isRecord) : [];
  const nodeList = Array.isArray(nodes) ? nodes.filter(isRecord) : [];
  const claimsChecked = Array.isArray(claims);
  const nodesChecked = Array.isArray(nodes);
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const hours =
    typeof staleHours === 'number' && Number.isFinite(staleHours) && staleHours >= 0
      ? staleHours
      : DEFAULT_STALE_HOURS;
  const nodeHours =
    typeof nodeStaleHours === 'number' && Number.isFinite(nodeStaleHours) && nodeStaleHours >= 0
      ? nodeStaleHours
      : DEFAULT_NODE_STALE_HOURS;
  const thresholdMs = hours * HOUR_MS;
  const nodeThresholdMs = nodeHours * HOUR_MS;
  const contexts = contextMapFor(taskContexts);

  const expiredLeaseTasks = [];
  const legacyUnleasedStaleTasks = [];
  const expiredClaims = [];
  const offlineNodeClaims = [];
  const completedMissingPr = [];
  const unlinkedTasks = [];
  const openDecisionsWithoutEvidence = [];

  // Index evidence by target so per-decision linkage is a lookup.
  const evidenceByDecisionId = new Map();
  const evidenceByContenderId = new Map();
  for (const row of evidenceList) {
    const targetId = typeof row.targetId === 'string' ? row.targetId : '';
    if (targetId === '') {
      continue;
    }
    if (row.targetType === 'decision') {
      pushUnique(evidenceByDecisionId, targetId, row);
    } else if (row.targetType === 'contender') {
      pushUnique(evidenceByContenderId, targetId, row);
    }
  }

  // Index nodes by id once so per-claim holder checks are a lookup.
  const nodeById = new Map();
  if (nodesChecked) {
    for (const node of nodeList) {
      const id = typeof node.nodeId === 'string' && node.nodeId !== '' ? node.nodeId : '';
      if (id !== '') {
        nodeById.set(id, node);
      }
    }
  }

  for (const task of taskList) {
    const id = typeof task.id === 'string' ? task.id : '';
    const status = typeof task.status === 'string' ? task.status : '';
    const title = typeof task.title === 'string' ? task.title : '';
    const links = linksForContext(contexts.get(id));

    if (status === 'claimed') {
      const finding = claimedTaskFinding(task, id, title, now, thresholdMs, hours);
      if (finding !== null) {
        if (finding.kind === 'expired_lease_tasks') {
          expiredLeaseTasks.push(finding);
        } else {
          legacyUnleasedStaleTasks.push(finding);
        }
      }
    }

    if (status === 'completed') {
      const storedPrs = stringArray(links.pullRequests);
      const resultSummary = typeof task.resultSummary === 'string' ? task.resultSummary : '';
      const summaryPrs = extractGithubPullRequestUrls(resultSummary);
      if (storedPrs.length === 0 && summaryPrs.length === 0) {
        completedMissingPr.push({
          kind: 'completed_missing_pr',
          taskId: id,
          title,
          status,
          completedAt: asStringOrNull(task.completedAt),
          resultSummary: resultSummary === '' ? null : resultSummary,
          detail:
            'completed with no PR links in taskContext.links.pullRequests and no GitHub PR URL in resultSummary',
        });
      }
    }

    // Spec: tasks with no outcomeIds linked (any status; the finding
    // carries the status so freshly created open tasks are visible as
    // such in the report).
    if (stringArray(links.outcomeIds).length === 0) {
      unlinkedTasks.push({
        kind: 'unlinked_tasks',
        taskId: id,
        title,
        status,
        detail: 'no outcomeIds linked in task context',
      });
    }
  }

  auditClaimRecords({
    claimList,
    nodesChecked,
    nodeById,
    now,
    nodeHours,
    nodeThresholdMs,
    expiredClaims,
    offlineNodeClaims,
  });

  for (const decision of decisionList) {
    const status = typeof decision.status === 'string' ? decision.status : '';
    if (!OPEN_PROVISIONAL_DECISION_STATUSES.has(status)) {
      continue;
    }
    const decisionId = typeof decision.id === 'string' ? decision.id : '';
    const direct = evidenceByDecisionId.get(decisionId) ?? [];
    const contenderIds = new Set(
      stringArray(
        Array.isArray(decision.contenders)
          ? decision.contenders
              .filter(isRecord)
              .map((contender) => (typeof contender.id === 'string' ? contender.id : ''))
          : [],
      ),
    );
    let viaContenders = 0;
    for (const contenderId of contenderIds) {
      viaContenders += (evidenceByContenderId.get(contenderId) ?? []).length;
    }
    const linkedEvidenceCount = direct.length + viaContenders;
    if (linkedEvidenceCount === 0) {
      openDecisionsWithoutEvidence.push({
        kind: 'open_decisions_without_evidence',
        decisionId,
        outcomeId: asStringOrNull(decision.outcomeId),
        status,
        question: asStringOrNull(decision.question),
        evidenceCount: 0,
        detail: `status "${status}" with 0 linked evidence records`,
      });
    }
  }

  // Backward-compatible umbrella over both stale-claim kinds, in task
  // iteration order (expired leases first per task, then legacy).
  const staleClaimedTasks = [...expiredLeaseTasks, ...legacyUnleasedStaleTasks];
  const findings = {
    staleClaimedTasks,
    expiredLeaseTasks,
    legacyUnleasedStaleTasks,
    expiredClaims,
    offlineNodeClaims,
    completedMissingPr,
    unlinkedTasks,
    openDecisionsWithoutEvidence,
  };
  const totalFindings =
    staleClaimedTasks.length +
    expiredClaims.length +
    offlineNodeClaims.length +
    completedMissingPr.length +
    unlinkedTasks.length +
    openDecisionsWithoutEvidence.length;

  return {
    projectId: safeProjectId,
    generatedAt: new Date(now).toISOString(),
    staleHours: hours,
    nodeStaleHours: nodeHours,
    claimsChecked,
    nodesChecked,
    counts: {
      tasks: taskList.length,
      claimedTasks: taskList.filter((task) => task.status === 'claimed').length,
      completedTasks: taskList.filter((task) => task.status === 'completed').length,
      decisions: decisionList.length,
      openProvisionalDecisions: decisionList.filter((decision) =>
        OPEN_PROVISIONAL_DECISION_STATUSES.has(
          typeof decision.status === 'string' ? decision.status : '',
        ),
      ).length,
      evidence: evidenceList.length,
      staleClaimedTasks: staleClaimedTasks.length,
      expiredLeaseTasks: expiredLeaseTasks.length,
      legacyUnleasedStaleTasks: legacyUnleasedStaleTasks.length,
      claims: claimsChecked ? claimList.length : 0,
      expiredClaims: expiredClaims.length,
      offlineNodeClaims: offlineNodeClaims.length,
      completedMissingPr: completedMissingPr.length,
      unlinkedTasks: unlinkedTasks.length,
      openDecisionsWithoutEvidence: openDecisionsWithoutEvidence.length,
      findings: totalFindings,
    },
    findings,
    status: totalFindings > 0 ? 'needs_attention' : 'healthy',
  };
}

function pushUnique(map, key, value) {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [value]);
  } else {
    list.push(value);
  }
}

/** Normalize taskContexts (object keyed by task id, or array) to a Map. */
function contextMapFor(taskContexts) {
  const map = new Map();
  if (Array.isArray(taskContexts)) {
    for (const context of taskContexts) {
      if (!isRecord(context)) {
        continue;
      }
      const id =
        typeof context.taskId === 'string' && context.taskId !== ''
          ? context.taskId
          : isRecord(context.task) && typeof context.task.id === 'string'
            ? context.task.id
            : '';
      if (id !== '') {
        map.set(id, context);
      }
    }
  } else if (isRecord(taskContexts)) {
    for (const [id, context] of Object.entries(taskContexts)) {
      if (id !== '') {
        map.set(id, context);
      }
    }
  }
  return map;
}

/** The stored links record inside a task-context response (links/taskLinks). */
function linksForContext(context) {
  if (!isRecord(context)) {
    return {};
  }
  if (isRecord(context.links)) {
    return context.links;
  }
  if (isRecord(context.taskLinks)) {
    return context.taskLinks;
  }
  // Tolerate a bare links record passed directly.
  return context;
}

/**
 * One stale-claimed-task finding, or null when the task is not stale.
 *
 * Lease-backed claims (PR #41) are classified by the lease alone: a task
 * with a parseable leaseExpiresAt is stale exactly when
 * Date.parse(leaseExpiresAt) <= now, no matter how recently it was
 * claimed (a renewed lease keeps a long-running task healthy, and an
 * expired lease is dead even when claimedAt is fresh). Only claimed
 * tasks with no parseable leaseExpiresAt — claimed before leases were
 * stored — fall back to claimedAt/updatedAt age versus the threshold.
 */
function claimedTaskFinding(task, id, title, now, thresholdMs, hours) {
  const leaseExpiresAtMs = toEpochMs(task.leaseExpiresAt);
  if (leaseExpiresAtMs !== null) {
    if (leaseExpiresAtMs > now) {
      // Active lease: never stale-by-age, however old claimedAt is.
      return null;
    }
    const overdueHours = round2((now - leaseExpiresAtMs) / HOUR_MS);
    const assignedNodeId = asStringOrNull(task.assignedNodeId);
    const nodeClause = assignedNodeId !== null ? ` by ${assignedNodeId}` : '';
    const leaseMs =
      typeof task.leaseMs === 'number' && Number.isFinite(task.leaseMs) ? task.leaseMs : null;
    const leaseClause = leaseMs !== null ? `lease ${round2(leaseMs / 60_000)}m, ` : '';
    return {
      kind: 'expired_lease_tasks',
      taskId: id,
      title,
      status: 'claimed',
      assignedNodeId,
      assignedAgent: asStringOrNull(task.assignedAgent),
      claimedAt: asStringOrNull(task.claimedAt),
      updatedAt: asStringOrNull(task.updatedAt),
      leaseExpiresAt: asStringOrNull(task.leaseExpiresAt),
      leaseMs,
      overdueHours,
      staleHours: hours,
      detail:
        `lease expired ${overdueHours}h ago${nodeClause} (${leaseClause}` +
        `leaseExpiresAt ${asStringOrNull(task.leaseExpiresAt)}); reclaim or release the claim`,
    };
  }

  // Legacy fallback for claimed tasks without a usable leaseExpiresAt:
  // claimedAt is authoritative for staleness; fall back to updatedAt when
  // the record predates that field. Without either timestamp the age is
  // unknown, so the task is not reported as stale.
  const claimedAtMs = toEpochMs(task.claimedAt);
  const updatedAtMs = toEpochMs(task.updatedAt);
  let stalenessField = null;
  let sinceMs = null;
  if (claimedAtMs !== null) {
    stalenessField = 'claimedAt';
    sinceMs = claimedAtMs;
  } else if (updatedAtMs !== null) {
    stalenessField = 'updatedAt';
    sinceMs = updatedAtMs;
  }
  if (sinceMs === null) {
    return null;
  }
  const ageMs = now - sinceMs;
  if (ageMs <= thresholdMs) {
    return null;
  }
  const ageHours = round2(ageMs / HOUR_MS);
  const assignedNodeId = asStringOrNull(task.assignedNodeId);
  const nodeClause = assignedNodeId !== null ? ` by ${assignedNodeId}` : '';
  // A present-but-unparseable lease is worth surfacing: the record is
  // corrupt, so its staleness is being judged by age instead.
  const leaseNote =
    asStringOrNull(task.leaseExpiresAt) !== null ? ' (leaseExpiresAt unparseable)' : '';
  return {
    kind: 'legacy_unleased_stale_tasks',
    taskId: id,
    title,
    status: 'claimed',
    assignedNodeId,
    assignedAgent: asStringOrNull(task.assignedAgent),
    claimedAt: asStringOrNull(task.claimedAt),
    updatedAt: asStringOrNull(task.updatedAt),
    leaseExpiresAt: asStringOrNull(task.leaseExpiresAt),
    stalenessField,
    ageHours,
    staleHours: hours,
    detail:
      `claimed ${ageHours}h ago${nodeClause} (threshold ${hours}h, from ${stalenessField})` +
      leaseNote,
  };
}

/**
 * Audit active file claims (GET /projects/:p/claims) against the node list
 * (GET /api/lan/nodes). Mutates the two finding buckets it is given.
 *
 * The coordinator only serves active claims, so an expiresAt in the past
 * means the record is inconsistent (or clocks disagree) and the claim
 * should not be honored. Holder checks classify claims whose node is
 * revoked, unknown, or has not heartbeated within the node-stale window.
 */
function auditClaimRecords({
  claimList,
  nodesChecked,
  nodeById,
  now,
  nodeHours,
  nodeThresholdMs,
  expiredClaims,
  offlineNodeClaims,
}) {
  for (const claim of claimList) {
    const claimId = asStringOrNull(claim.claimId) ?? asStringOrNull(claim.id);
    const nodeId = asStringOrNull(claim.nodeId);
    const expiresAtMs = toEpochMs(claim.expiresAt);

    if (expiresAtMs === null || expiresAtMs <= now) {
      expiredClaims.push({
        kind: 'expired_claims',
        claimId,
        nodeId,
        agentId: asStringOrNull(claim.agentId),
        branch: asStringOrNull(claim.branch),
        worktree: asStringOrNull(claim.worktree),
        files: stringArray(claim.files),
        expiresAt: asStringOrNull(claim.expiresAt),
        detail:
          expiresAtMs === null
            ? 'claim expiresAt missing or unparseable; treat as expired and release it'
            : `claim expired ${round2((now - expiresAtMs) / HOUR_MS)}h ago but still served as active; release it`,
      });
      continue;
    }

    if (!nodesChecked) {
      continue;
    }
    const base = {
      claimId,
      nodeId,
      agentId: asStringOrNull(claim.agentId),
      branch: asStringOrNull(claim.branch),
      worktree: asStringOrNull(claim.worktree),
      files: stringArray(claim.files),
      expiresAt: asStringOrNull(claim.expiresAt),
    };
    const node = nodeId !== null ? nodeById.get(nodeId) : undefined;
    if (node === undefined) {
      offlineNodeClaims.push({
        ...base,
        kind: 'offline_node_claims',
        nodeLastSeenAt: null,
        detail: `holder node ${nodeId ?? '(unknown)'} not in the coordinator node list (revoked or removed); release the claim`,
      });
      continue;
    }
    if (node.revoked === true) {
      offlineNodeClaims.push({
        ...base,
        kind: 'offline_node_claims',
        nodeLastSeenAt: asStringOrNull(node.lastSeenAt),
        detail: 'holder node is revoked; release the claim',
      });
      continue;
    }
    const lastSeenMs = toEpochMs(node.lastSeenAt);
    if (lastSeenMs === null) {
      offlineNodeClaims.push({
        ...base,
        kind: 'offline_node_claims',
        nodeLastSeenAt: asStringOrNull(node.lastSeenAt),
        detail:
          'holder node lastSeenAt missing or unparseable; release the claim or check the node',
      });
      continue;
    }
    const silentHours = round2((now - lastSeenMs) / HOUR_MS);
    if (now - lastSeenMs > nodeThresholdMs) {
      offlineNodeClaims.push({
        ...base,
        kind: 'offline_node_claims',
        nodeLastSeenAt: asStringOrNull(node.lastSeenAt),
        detail: `holder node last seen ${silentHours}h ago (> ${nodeHours}h threshold); release the claim or revive the node`,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// CLI: argument parsing
// ---------------------------------------------------------------------------

class UsageError extends Error {}

const CLI_VALUE_FLAGS = new Map([
  ['config', 'config'],
  ['server', 'server'],
  ['tls-cert', 'tlsCert'],
  ['tls-pin', 'tlsPin'],
  ['format', 'format'],
]);

const OUTPUT_FORMATS = new Map([
  ['text', 'text'],
  ['markdown', 'markdown'],
  ['md', 'markdown'],
  ['json', 'json'],
]);

function parseHoursFlag(rawName, raw, fallback) {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new UsageError(`Invalid --${rawName}: expected a non-negative number, got ${raw}`);
  }
  return parsed;
}

/**
 * Parse the CLI argv (pure; throws UsageError). Returns
 * { config, server, tlsCert, tlsPin, projects, staleHours, nodeStaleHours,
 *   format, json, help } where projects is an array of project ids/names
 * ([] means all projects), format is "text" | "markdown" | "json", and
 * json is a backward-compatibility shorthand for format === "json".
 */
export function parseAuditArgs(argv) {
  const values = {
    config: undefined,
    server: undefined,
    tlsCert: undefined,
    tlsPin: undefined,
    format: undefined,
  };
  const projectRefs = [];
  let sawAllProjects = false;
  let staleHoursRaw;
  let nodeStaleHoursRaw;
  let jsonRequested = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (rawName === 'json') {
      if (inline === undefined || inline === 'true') {
        jsonRequested = true;
      } else if (inline === 'false') {
        jsonRequested = false;
      } else {
        throw new UsageError(`Option --json does not take a value: ${inline}`);
      }
      continue;
    }
    if (rawName === 'project') {
      // Repeatable: each occurrence takes one id/name or a comma list.
      let value = inline;
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new UsageError('Missing value for --project');
        }
        value = next;
        index += 1;
      }
      if (value.trim() === '') {
        throw new UsageError('Missing value for --project');
      }
      const entries = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      if (entries.length === 0) {
        throw new UsageError('Missing value for --project');
      }
      for (const entry of entries) {
        if (entry.toLowerCase() === 'all') {
          sawAllProjects = true;
        } else {
          projectRefs.push(entry);
        }
      }
      continue;
    }
    if (
      rawName !== 'stale-hours' &&
      rawName !== 'node-stale-hours' &&
      !CLI_VALUE_FLAGS.has(rawName)
    ) {
      throw new UsageError(`Unknown option: --${rawName}`);
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new UsageError(`Missing value for --${rawName}`);
      }
      value = next;
      index += 1;
    }
    if (value.trim() === '') {
      throw new UsageError(`Missing value for --${rawName}`);
    }
    if (rawName === 'stale-hours') {
      staleHoursRaw = value;
    } else if (rawName === 'node-stale-hours') {
      nodeStaleHoursRaw = value;
    } else {
      values[CLI_VALUE_FLAGS.get(rawName)] = value;
    }
  }
  if (sawAllProjects && projectRefs.length > 0) {
    throw new UsageError('Option --project "all" cannot be combined with other projects');
  }
  const projects = sawAllProjects ? [] : projectRefs;
  const staleHours = parseHoursFlag('stale-hours', staleHoursRaw, DEFAULT_STALE_HOURS);
  const nodeStaleHours = parseHoursFlag(
    'node-stale-hours',
    nodeStaleHoursRaw,
    DEFAULT_NODE_STALE_HOURS,
  );
  // --format wins when given; --json alone selects json.
  let format = jsonRequested ? 'json' : 'text';
  if (values.format !== undefined) {
    const normalized = OUTPUT_FORMATS.get(values.format.trim().toLowerCase());
    if (normalized === undefined) {
      throw new UsageError(
        `Invalid --format: expected text, markdown, or json, got ${values.format}`,
      );
    }
    format = normalized;
  }
  return {
    ...values,
    projects,
    staleHours,
    nodeStaleHours,
    format,
    json: format === 'json',
    help,
  };
}

// ---------------------------------------------------------------------------
// CLI: config, TLS, transport
// ---------------------------------------------------------------------------

function expandHome(target) {
  if (target === '~') {
    return homedir();
  }
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

function loadNodeConfig(configPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(
      `Node config not found or invalid at ${configPath}. ` +
        'Join the team first: node scripts/lan-join.mjs --server <url> --code <CODE>',
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`Node config at ${configPath} must be a JSON object`);
  }
  const serverUrlRaw = parsed.serverUrl ?? parsed.server ?? parsed.baseUrl ?? parsed.url;
  if (typeof serverUrlRaw !== 'string' || serverUrlRaw.trim() === '') {
    throw new Error(`Node config at ${configPath} does not contain a server URL`);
  }
  const token = parsed.token;
  if (typeof token !== 'string' || token === '') {
    throw new Error(`Node config at ${configPath} does not contain a node credential`);
  }
  const savedPin =
    typeof parsed.tlsFingerprint === 'string' && parsed.tlsFingerprint.trim() !== ''
      ? parsed.tlsFingerprint.trim()
      : typeof parsed.tlsPin === 'string' && parsed.tlsPin.trim() !== ''
        ? parsed.tlsPin.trim()
        : undefined;
  const savedCert =
    typeof parsed.tlsCertPem === 'string' && parsed.tlsCertPem.trim() !== ''
      ? parsed.tlsCertPem.trim()
      : typeof parsed.tlsCert === 'string' && parsed.tlsCert.trim() !== ''
        ? parsed.tlsCert.trim()
        : undefined;
  return {
    configPath,
    serverUrl: serverUrlRaw.trim().replace(/\/+$/g, ''),
    token,
    savedPin,
    savedCert,
  };
}

/** Resolve a --tls-cert value or saved cert: PEM inline, PEM/base64url file, or base64url DER. */
function resolveCertInput(raw) {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return trimmed;
  }
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate)) {
    const fromFile = readFileSync(candidate, 'utf8').trim();
    if (fromFile.includes('-----BEGIN')) {
      return fromFile;
    }
    return derToCertPem(base64UrlToBuffer(fromFile));
  }
  if (!BASE64URL_PATTERN.test(trimmed)) {
    throw new UsageError(
      'Invalid --tls-cert: expected PEM text, a PEM file path, or compact base64url DER',
    );
  }
  const der = base64UrlToBuffer(trimmed);
  if (der.length === 0) {
    throw new UsageError('Invalid --tls-cert: decoded certificate is empty');
  }
  return derToCertPem(der);
}

/**
 * Fail-closed TLS resolution (mirrors lan-client): an https:// coordinator
 * needs the pinned certificate when self-signed; a fingerprint alone is
 * never sufficient; pin material is ignored for loopback http:// tunnels.
 */
function resolveTlsMaterial({ serverUrl, flagCert, flagPin, savedCert, savedPin }) {
  let protocol = null;
  let hostname = '';
  try {
    const parsed = new URL(serverUrl);
    protocol = parsed.protocol;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    throw new UsageError(`Invalid --server URL: ${serverUrl}`);
  }
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  const explicitCert = flagCert !== undefined ? resolveCertInput(flagCert) : null;
  let explicitPin = null;
  if (flagPin !== undefined) {
    explicitPin = normalizeFingerprintSha256(flagPin);
    if (explicitPin === null) {
      throw new UsageError('Invalid --tls-pin: expected sha256:<64 hex>');
    }
  }
  const savedPinNormalized = savedPin !== undefined ? normalizeFingerprintSha256(savedPin) : null;
  const savedCertPem = savedCert !== undefined ? resolveCertInput(savedCert) : null;
  const certPem = explicitCert ?? savedCertPem;
  const hasExplicit = explicitCert !== null || explicitPin !== null;
  const hasAnyMaterial = hasExplicit || certPem !== null || savedPinNormalized !== null;

  if (protocol === 'https:') {
    if (certPem === null && (explicitPin !== null || savedPinNormalized !== null)) {
      throw new UsageError(
        'https:// coordinator with only a TLS fingerprint is not sufficient; ' +
          'pass --tls-cert (PEM, PEM file path, or compact base64url DER) or join over pinned HTTPS.',
      );
    }
    if (certPem !== null) {
      const computed = computeCertFingerprintSha256(certPem);
      const pin = explicitPin ?? savedPinNormalized;
      if (pin !== null && pin !== computed) {
        throw new UsageError(
          `TLS certificate fingerprint mismatch: expected ${pin}, certificate fingerprint is ${computed}`,
        );
      }
      return { caPem: certPem, warnings: [] };
    }
    return { caPem: null, warnings: [] };
  }

  if (protocol === 'http:') {
    if (hasAnyMaterial) {
      if (!loopback || hasExplicit) {
        throw new UsageError(
          `--tls-cert/--tls-pin requires an https:// server URL (got "${serverUrl}"). ` +
            'Use the saved pinned https:// server from lan-join, or drop --tls-cert/--tls-pin for loopback http:// over an SSH tunnel.',
        );
      }
      // A saved cert/pin from an earlier HTTPS join must not block the
      // loopback HTTP + SSH-tunnel mode.
      return {
        caPem: null,
        warnings: [
          'Saved TLS certificate/fingerprint ignored for loopback http:// (SSH tunnel mode)',
        ],
      };
    }
    const warnings = [];
    if (!loopback) {
      warnings.push(
        `Non-loopback http:// coordinator ${serverUrl}: the node token travels in cleartext over the LAN`,
      );
    }
    return { caPem: null, warnings };
  }

  throw new UsageError(`Unsupported coordinator URL protocol: ${serverUrl}`);
}

class LanHttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'LanHttpError';
    this.status = status;
    this.body = body;
  }
}

function isModelNotConfigured(error) {
  return (
    error instanceof LanHttpError &&
    error.status === 404 &&
    isRecord(error.body) &&
    error.body.error === 'MODEL_NOT_CONFIGURED'
  );
}

/** Minimal read-only HTTPS/HTTP GET client (no retries: audit tool). */
class LanTransport {
  constructor({ serverUrl, token, caPem, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.serverUrl = serverUrl;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.agent = caPem !== null ? new https.Agent({ ca: caPem, rejectUnauthorized: true }) : null;
  }

  close() {
    if (this.agent !== null) {
      this.agent.destroy();
      this.agent = null;
    }
  }

  async get(route) {
    const { status, body } = await this.requestOnce(route);
    if (status < 200 || status >= 300) {
      const message =
        isRecord(body) && typeof body.message === 'string' ? body.message : `HTTP ${status}`;
      throw new LanHttpError(`GET ${route} failed: ${message} (status ${status})`, status, body);
    }
    return body;
  }

  requestOnce(route) {
    return new Promise((resolve, reject) => {
      const suffix = route.startsWith('/') ? route : `/${route}`;
      let target;
      try {
        target = new URL(`${this.serverUrl}${suffix}`);
      } catch {
        reject(new Error(`Invalid coordinator URL: ${this.serverUrl}`));
        return;
      }
      const isHttps = target.protocol === 'https:';
      if (!isHttps && target.protocol !== 'http:') {
        reject(new Error(`Unsupported coordinator URL protocol: ${target.protocol}`));
        return;
      }
      const headers = { accept: 'application/json' };
      if (this.token !== '') {
        headers.authorization = `Bearer ${this.token}`;
      }
      const options = { method: 'GET', headers };
      if (isHttps && this.agent !== null) {
        options.agent = this.agent;
      }
      const req = (isHttps ? https : http).request(target, options, (res) => {
        const chunks = [];
        let received = 0;
        res.on('data', (chunk) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) {
            res.destroy();
            req.destroy(new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes: ${route}`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const trimmed = text.trim();
          let body = null;
          if (trimmed !== '') {
            try {
              body = JSON.parse(trimmed);
            } catch {
              body = trimmed;
            }
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      });
      req.setTimeout(this.timeoutMs, () => {
        req.destroy(new Error(`Request timed out after ${this.timeoutMs}ms: ${route}`));
      });
      req.on('error', reject);
      req.end();
    });
  }
}

// ---------------------------------------------------------------------------
// CLI: gathering and report
// ---------------------------------------------------------------------------

function projectApiPath(projectId, suffix = '') {
  return `/api/lan/projects/${encodeURIComponent(projectId)}${suffix}`;
}

/** GET a model route, treating 404 MODEL_NOT_CONFIGURED as "not configured". */
async function fetchModelOptional(transport, route) {
  try {
    return { configured: true, body: await transport.get(route) };
  } catch (error) {
    if (isModelNotConfigured(error)) {
      return { configured: false, body: null };
    }
    throw error;
  }
}

/** GET a claims route, treating 404 as "claims not supported here". */
async function fetchClaimsOptional(transport, projectId) {
  try {
    return { available: true, body: await transport.get(projectApiPath(projectId, '/claims')) };
  } catch (error) {
    if (error instanceof LanHttpError && error.status === 404) {
      return { available: false, body: null };
    }
    throw error;
  }
}

/** GET /api/lan/nodes, treating 404 as "node list not supported here". */
async function fetchNodesOptional(transport) {
  try {
    return { available: true, body: await transport.get('/api/lan/nodes') };
  } catch (error) {
    if (error instanceof LanHttpError && error.status === 404) {
      return { available: false, body: null };
    }
    throw error;
  }
}

async function collectProjectAudit(
  transport,
  projectId,
  { staleHours, nodeStaleHours, nodes, nowMs },
) {
  const tasksBody = await transport.get(projectApiPath(projectId, '/tasks'));
  const tasks = isRecord(tasksBody) && Array.isArray(tasksBody.tasks) ? tasksBody.tasks : [];

  // Task contexts in parallel; a 404 means the task vanished between the
  // list and this read — treat it as "no context" rather than failing
  // the whole audit.
  const contexts = await Promise.all(
    tasks.map(async (task) => {
      const id = isRecord(task) && typeof task.id === 'string' ? task.id : '';
      if (id === '') {
        return null;
      }
      try {
        return await transport.get(
          projectApiPath(projectId, `/tasks/${encodeURIComponent(id)}/context`),
        );
      } catch (error) {
        if (error instanceof LanHttpError && error.status === 404) {
          return null;
        }
        throw error;
      }
    }),
  );
  const taskContexts = {};
  tasks.forEach((task, index) => {
    const id = isRecord(task) && typeof task.id === 'string' ? task.id : '';
    if (id !== '') {
      taskContexts[id] = contexts[index];
    }
  });

  // Active file claims (GET /projects/:p/claims). A 404 means this
  // coordinator predates the claims API — skip claim checks rather
  // than failing the audit.
  const claimsResult = await fetchClaimsOptional(transport, projectId);
  const claims =
    claimsResult.available && isRecord(claimsResult.body) && Array.isArray(claimsResult.body.claims)
      ? claimsResult.body.claims
      : [];

  const summary = await fetchModelOptional(transport, projectApiPath(projectId, '/model'));
  const means = summary.configured
    ? await fetchModelOptional(transport, projectApiPath(projectId, '/model/means'))
    : { configured: false, body: null };
  const evidenceResult = summary.configured
    ? await fetchModelOptional(transport, projectApiPath(projectId, '/model/evidence'))
    : { configured: false, body: null };
  const decisions =
    means.configured && isRecord(means.body) && Array.isArray(means.body.decisions)
      ? means.body.decisions
      : [];
  const evidence =
    evidenceResult.configured &&
    isRecord(evidenceResult.body) &&
    Array.isArray(evidenceResult.body.evidence)
      ? evidenceResult.body.evidence
      : [];

  const audit = auditProjectRecords({
    projectId,
    tasks,
    taskContexts,
    decisions,
    evidence,
    claims: claimsResult.available ? claims : undefined,
    nodes,
    nowMs,
    staleHours,
    nodeStaleHours,
  });
  return {
    audit,
    modelConfigured: summary.configured,
    intentApprovalStatus:
      summary.configured &&
      isRecord(summary.body) &&
      typeof summary.body.approvalStatus === 'string'
        ? summary.body.approvalStatus
        : null,
  };
}

async function runAudit(parsed) {
  const nowMs = Date.now();
  const configPath =
    parsed.config !== undefined
      ? path.resolve(expandHome(parsed.config.trim()))
      : defaultConfigPath();
  const loaded = loadNodeConfig(configPath);
  const serverUrl =
    parsed.server !== undefined ? parsed.server.trim().replace(/\/+$/g, '') : loaded.serverUrl;
  if (serverUrl === '') {
    throw new Error('Coordinator URL is empty; pass --server <url> or fix the node config');
  }
  const tls = resolveTlsMaterial({
    serverUrl,
    flagCert: parsed.tlsCert,
    flagPin: parsed.tlsPin,
    savedCert: loaded.savedCert,
    savedPin: loaded.savedPin,
  });
  for (const warning of tls.warnings) {
    console.error(`Warning: ${sanitizeTerminal(warning)}`);
  }
  const transport = new LanTransport({ serverUrl, token: loaded.token, caPem: tls.caPem });
  try {
    const projectsBody = await transport.get('/api/lan/projects');
    const projects =
      isRecord(projectsBody) && Array.isArray(projectsBody.projects)
        ? projectsBody.projects
        : Array.isArray(projectsBody)
          ? projectsBody
          : [];
    const knownProjects = projects.filter(
      (project) => isRecord(project) && typeof project.id === 'string' && project.id !== '',
    );
    const nameById = new Map(
      knownProjects.map((project) => [
        project.id,
        typeof project.name === 'string' && project.name !== '' ? project.name : null,
      ]),
    );

    let selected = knownProjects;
    if (parsed.projects.length > 0) {
      selected = selectProjects(knownProjects, parsed.projects, serverUrl);
    }

    // Team node list (shared across projects) for claim-holder freshness
    // checks. A 404 means this coordinator predates /api/lan/nodes —
    // skip those checks rather than failing the audit.
    let nodes;
    const nodesResult = await fetchNodesOptional(transport);
    if (nodesResult.available) {
      nodes =
        isRecord(nodesResult.body) && Array.isArray(nodesResult.body.nodes)
          ? nodesResult.body.nodes
          : [];
    } else {
      nodes = undefined;
      console.error(
        'Warning: /api/lan/nodes unavailable on this coordinator; offline-node claim checks skipped',
      );
    }

    const audits = [];
    for (const project of selected) {
      const collected = await collectProjectAudit(transport, project.id, {
        staleHours: parsed.staleHours,
        nodeStaleHours: parsed.nodeStaleHours,
        nodes,
        nowMs,
      });
      audits.push({
        ...collected.audit,
        projectName: nameById.get(project.id) ?? null,
        modelConfigured: collected.modelConfigured,
        intentApprovalStatus: collected.intentApprovalStatus,
      });
    }

    return {
      generatedAt: new Date(nowMs).toISOString(),
      staleHours: parsed.staleHours,
      nodeStaleHours: parsed.nodeStaleHours,
      projectsAudited: audits.length,
      projects: audits,
      totals: {
        projects: audits.length,
        healthy: audits.filter((audit) => audit.status === 'healthy').length,
        needsAttention: audits.filter((audit) => audit.status === 'needs_attention').length,
        findings: audits.reduce((sum, audit) => sum + audit.counts.findings, 0),
        expiredLeaseTasks: audits.reduce((sum, audit) => sum + audit.counts.expiredLeaseTasks, 0),
        legacyUnleasedStaleTasks: audits.reduce(
          (sum, audit) => sum + audit.counts.legacyUnleasedStaleTasks,
          0,
        ),
        expiredClaims: audits.reduce((sum, audit) => sum + audit.counts.expiredClaims, 0),
        offlineNodeClaims: audits.reduce((sum, audit) => sum + audit.counts.offlineNodeClaims, 0),
        completedMissingPr: audits.reduce((sum, audit) => sum + audit.counts.completedMissingPr, 0),
        unlinkedTasks: audits.reduce((sum, audit) => sum + audit.counts.unlinkedTasks, 0),
        openDecisionsWithoutEvidence: audits.reduce(
          (sum, audit) => sum + audit.counts.openDecisionsWithoutEvidence,
          0,
        ),
      },
      status: audits.some((audit) => audit.status === 'needs_attention')
        ? 'needs_attention'
        : 'healthy',
    };
  } finally {
    transport.close();
  }
}

/**
 * Resolve --project refs (ids or names, possibly repeated) against the
 * coordinator's project list. Throws a plain Error (exit code 1) naming
 * every missing ref and previewing the known projects.
 */
function selectProjects(knownProjects, requested, serverUrl) {
  const selected = [];
  const seen = new Set();
  const missing = [];
  for (const ref of requested) {
    const found = knownProjects.find(
      (project) =>
        project.id === ref ||
        (typeof project.name === 'string' && project.name !== '' && project.name === ref),
    );
    if (found === undefined) {
      missing.push(ref);
    } else if (!seen.has(found.id)) {
      seen.add(found.id);
      selected.push(found);
    }
  }
  if (missing.length > 0) {
    const known = knownProjects.map((project) => {
      const name = typeof project.name === 'string' && project.name !== '' ? project.name : null;
      return name !== null && name !== project.id ? `${project.id} (${name})` : project.id;
    });
    const preview = known.slice(0, 20).join(', ');
    throw new Error(
      `Project(s) not found on coordinator ${serverUrl}: ${missing.join(', ')}. ` +
        `Known projects: ${known.length === 0 ? '(none)' : preview}${known.length > 20 ? ', …' : ''}`,
    );
  }
  return selected;
}

// ---------------------------------------------------------------------------
// CLI: human output
// ---------------------------------------------------------------------------

// Strip ANSI escape sequences and terminal control characters so
// untrusted server-supplied strings cannot forge extra terminal lines.
// Mirrors the sanitizer in scripts/lan-client.mjs.
function sanitizeTerminal(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value);
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      const next = text[index + 1];
      if (next === '[') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner >= 0x40 && inner <= 0x7e) {
            break;
          }
        }
        index -= 1;
      } else if (next === ']') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner === 0x07 || (inner === 0x1b && text[index] === '\\')) {
            if (inner === 0x1b) {
              index += 1;
            }
            break;
          }
        }
        index -= 1;
      } else if (next !== undefined) {
        let cursor = index + 1;
        while (cursor < text.length) {
          const inner = text.charCodeAt(cursor);
          if (inner >= 0x20 && inner <= 0x2f) {
            cursor += 1;
            continue;
          }
          if (inner >= 0x30 && inner <= 0x7e) {
            cursor += 1;
          }
          break;
        }
        index = cursor - 1;
      }
      continue;
    }
    result += code < 0x20 || code === 0x7f ? ' ' : text[index];
  }
  return result;
}

function formatError(error) {
  if (error !== null && typeof error === 'object') {
    const status = typeof error.status === 'number' ? error.status : undefined;
    const body = isRecord(error.body) ? error.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    return sanitizeTerminal(status !== undefined ? `${message} (status ${status})` : message);
  }
  return sanitizeTerminal(error);
}

/** One human-readable line for a single finding (terminal-safetized). */
function findingLine(finding) {
  const title = finding.title !== '' ? `: ${sanitizeTerminal(finding.title)}` : '';
  switch (finding.kind) {
    case 'open_decisions_without_evidence': {
      const outcome =
        finding.outcomeId !== null ? ` outcome ${sanitizeTerminal(finding.outcomeId)},` : '';
      return (
        `${sanitizeTerminal(finding.decisionId)} [${sanitizeTerminal(finding.status)}]${outcome} ` +
        `${finding.evidenceCount} linked evidence record(s): ${sanitizeTerminal(finding.question ?? '')}`
      );
    }
    case 'expired_lease_tasks': {
      const node =
        finding.assignedNodeId !== null ? `, node ${sanitizeTerminal(finding.assignedNodeId)}` : '';
      const lease = finding.leaseMs !== null ? `, lease ${round2(finding.leaseMs / 60_000)}m` : '';
      return (
        `${sanitizeTerminal(finding.taskId)} [claimed] lease expired ${finding.overdueHours}h ago` +
        `${lease}${node} — reclaim or release the claim${title}`
      );
    }
    case 'legacy_unleased_stale_tasks': {
      const node =
        finding.assignedNodeId !== null ? `, node ${sanitizeTerminal(finding.assignedNodeId)}` : '';
      return (
        `${sanitizeTerminal(finding.taskId)} [claimed] age ${finding.ageHours}h > ${finding.staleHours}h ` +
        `(from ${sanitizeTerminal(finding.stalenessField)}${node})${title}`
      );
    }
    case 'expired_claims':
    case 'offline_node_claims': {
      const node = finding.nodeId !== null ? `, node ${sanitizeTerminal(finding.nodeId)}` : '';
      const branch = finding.branch !== null ? `, branch ${sanitizeTerminal(finding.branch)}` : '';
      const fileCount = ` (${finding.files.length} file(s))`;
      return `${sanitizeTerminal(finding.claimId ?? '(unnamed)')} [claim${node}${branch}]${fileCount} ${sanitizeTerminal(finding.detail)}`;
    }
    case 'completed_missing_pr':
      return `${sanitizeTerminal(finding.taskId)} [completed] no PR links in task context and no GitHub PR URL in resultSummary${title}`;
    default:
      return `${sanitizeTerminal(finding.taskId)} [${sanitizeTerminal(finding.status)}] no outcomeIds linked${title}`;
  }
}

function printFindingList(label, findings) {
  if (findings.length === 0) {
    return;
  }
  console.log(`  ${label} (${findings.length}):`);
  for (const finding of findings) {
    console.log(`    - ${findingLine(finding)}`);
  }
}

function printHumanReport(report) {
  console.log(
    `LAN records audit — ${report.projectsAudited} project(s), stale threshold ${report.staleHours}h, node-stale threshold ${report.nodeStaleHours}h`,
  );
  if (report.projects.length === 0) {
    console.log('  No projects on this coordinator.');
  }
  for (const audit of report.projects) {
    console.log('');
    const nameSuffix =
      audit.projectName !== null && audit.projectName !== audit.projectId
        ? ` (${sanitizeTerminal(audit.projectName)})`
        : '';
    console.log(`Project ${sanitizeTerminal(audit.projectId)}${nameSuffix}`);
    if (audit.modelConfigured === false) {
      console.log('  model store: not configured (decision/evidence checks skipped)');
    } else if (audit.intentApprovalStatus !== null) {
      console.log(`  intent approval: ${sanitizeTerminal(audit.intentApprovalStatus)}`);
    }
    console.log(
      `  tasks: ${audit.counts.tasks} (claimed ${audit.counts.claimedTasks}, completed ${audit.counts.completedTasks})`,
    );
    console.log(
      `  decisions: ${audit.counts.decisions} (open/revisit_flagged ${audit.counts.openProvisionalDecisions}), ` +
        `evidence records: ${audit.counts.evidence}`,
    );
    if (audit.claimsChecked) {
      console.log(
        `  active file claims: ${audit.counts.claims} (expired ${audit.counts.expiredClaims}, offline-node ${audit.counts.offlineNodeClaims})`,
      );
      if (!audit.nodesChecked) {
        console.log('  node list unavailable; offline-node claim checks skipped');
      }
    } else {
      console.log('  file claims: not supported on this coordinator (claim checks skipped)');
    }
    if (audit.counts.findings === 0) {
      console.log('  findings: none — records look healthy');
    } else {
      printFindingList('expired_lease_tasks', audit.findings.expiredLeaseTasks);
      printFindingList('legacy_unleased_stale_tasks', audit.findings.legacyUnleasedStaleTasks);
      printFindingList('expired_claims', audit.findings.expiredClaims);
      printFindingList('offline_node_claims', audit.findings.offlineNodeClaims);
      printFindingList('completed_missing_pr', audit.findings.completedMissingPr);
      printFindingList('unlinked_tasks', audit.findings.unlinkedTasks);
      printFindingList(
        'open_decisions_without_evidence',
        audit.findings.openDecisionsWithoutEvidence,
      );
    }
    console.log(`  status: ${audit.status === 'healthy' ? 'HEALTHY' : 'NEEDS ATTENTION'}`);
  }
  console.log('');
  const totals = report.totals;
  console.log(
    `Overall: ${report.status === 'healthy' ? 'HEALTHY' : 'NEEDS ATTENTION'} — ` +
      `${totals.projects} project(s): ${totals.healthy} healthy, ${totals.needsAttention} needing attention; ` +
      `${totals.findings} finding(s).`,
  );
}

// ---------------------------------------------------------------------------
// CLI: markdown output
// ---------------------------------------------------------------------------

/** Inline-safe Markdown text: control-free, pipe/backtick hardened. */
function mdText(value) {
  return sanitizeTerminal(value).replace(/`/g, "'").replace(/\|/g, '\\|').trim();
}

/** Markdown inline-code span, "—" when empty. */
function mdCode(value) {
  const clean = mdText(value);
  return clean === '' ? '—' : `\`${clean}\``;
}

/** Project label like `` `p1` (Alpha) ``. */
function mdProjectLabel(audit) {
  const name =
    audit.projectName !== null && audit.projectName !== audit.projectId
      ? ` (${mdText(audit.projectName)})`
      : '';
  return `${mdCode(audit.projectId)}${name}`;
}

function markdownFindingGroups(audit) {
  return [
    ['expired_lease_tasks', audit.findings.expiredLeaseTasks],
    ['legacy_unleased_stale_tasks', audit.findings.legacyUnleasedStaleTasks],
    ['expired_claims', audit.findings.expiredClaims],
    ['offline_node_claims', audit.findings.offlineNodeClaims],
    ['completed_missing_pr', audit.findings.completedMissingPr],
    ['unlinked_tasks', audit.findings.unlinkedTasks],
    ['open_decisions_without_evidence', audit.findings.openDecisionsWithoutEvidence],
  ];
}

function markdownFindingLine(finding) {
  const title = finding.title !== '' ? ` "${mdText(finding.title)}"` : '';
  switch (finding.kind) {
    case 'open_decisions_without_evidence': {
      const outcome = finding.outcomeId !== null ? `, outcome ${mdCode(finding.outcomeId)}` : '';
      return (
        `${mdCode(finding.decisionId)} [${mdText(finding.status)}]${outcome} — ` +
        `${finding.evidenceCount} linked evidence record(s): ${mdText(finding.question ?? '')}`
      );
    }
    case 'expired_lease_tasks': {
      const node =
        finding.assignedNodeId !== null ? `, node ${mdCode(finding.assignedNodeId)}` : '';
      const lease = finding.leaseMs !== null ? `, lease ${round2(finding.leaseMs / 60_000)}m` : '';
      return (
        `${mdCode(finding.taskId)}${title} — lease expired ${finding.overdueHours}h ago` +
        `${lease}${node}; reclaim or release the claim.`
      );
    }
    case 'legacy_unleased_stale_tasks': {
      const node =
        finding.assignedNodeId !== null ? `, node ${mdCode(finding.assignedNodeId)}` : '';
      return (
        `${mdCode(finding.taskId)}${title} — claimed ${finding.ageHours}h ago${node} ` +
        `(threshold ${finding.staleHours}h, from ${mdText(finding.stalenessField)}).`
      );
    }
    case 'expired_claims':
    case 'offline_node_claims': {
      const branch = finding.branch !== null ? ` on branch ${mdCode(finding.branch)}` : '';
      const fileCount = finding.files.length > 0 ? `, ${finding.files.length} file(s)` : '';
      return `claim ${mdCode(finding.claimId ?? '(unnamed)')}${branch}${fileCount} — ${mdText(finding.detail)}.`;
    }
    case 'completed_missing_pr':
      return (
        `${mdCode(finding.taskId)}${title} — no PR links in task context and no GitHub PR URL in ` +
        'resultSummary.'
      );
    default:
      return (
        `${mdCode(finding.taskId)}${title} [${mdText(finding.status)}] — no outcomeIds linked in ` +
        'task context.'
      );
  }
}

/**
 * Render the audit report as concise Markdown: a per-project summary
 * table followed by grouped findings, suitable for PRs or journals.
 * Pure: takes the JSON report object and returns a string.
 */
export function formatMarkdownReport(report) {
  const lines = [];
  lines.push('# LAN records audit');
  lines.push('');
  lines.push(
    `Generated ${mdText(report.generatedAt)} · ${report.projectsAudited} project(s) audited · ` +
      `stale threshold ${report.staleHours}h · node-stale threshold ${report.nodeStaleHours}h`,
  );
  lines.push('');
  lines.push('| Project | Tasks | Decisions | Claims | Findings | Status |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const audit of report.projects) {
    const status = audit.status === 'healthy' ? 'healthy' : '**needs attention**';
    const tasksCell = `${audit.counts.tasks} (${audit.counts.claimedTasks} claimed, ${audit.counts.completedTasks} completed)`;
    const claimsCell = audit.claimsChecked ? `${audit.counts.claims} active` : '—';
    lines.push(
      `| ${mdProjectLabel(audit)} | ${tasksCell} | ${audit.counts.decisions} | ${claimsCell} | ${audit.counts.findings} | ${status} |`,
    );
  }

  const withFindings = report.projects.filter((audit) => audit.counts.findings > 0);
  if (withFindings.length > 0) {
    lines.push('');
    lines.push('## Findings');
    for (const audit of withFindings) {
      lines.push('');
      lines.push(`### ${mdProjectLabel(audit)}`);
      for (const [kind, findings] of markdownFindingGroups(audit)) {
        if (findings.length === 0) {
          continue;
        }
        lines.push('');
        lines.push(`- **${kind} (${findings.length})**`);
        for (const finding of findings) {
          lines.push(`  - ${markdownFindingLine(finding)}`);
        }
      }
    }
  }

  const notes = [];
  const claimsSkipped = report.projects.filter((audit) => !audit.claimsChecked).length;
  if (claimsSkipped > 0) {
    notes.push(
      `file-claim checks unavailable for ${claimsSkipped} project(s) (no claims endpoint)`,
    );
  }
  if (report.projects.some((audit) => audit.claimsChecked && !audit.nodesChecked)) {
    notes.push('node-freshness checks skipped (coordinator has no /api/lan/nodes)');
  }
  if (notes.length > 0) {
    lines.push('');
    lines.push(`_Note: ${notes.join('; ')}._`);
  }

  lines.push('');
  const totals = report.totals;
  lines.push(
    `**Overall: ${report.status === 'healthy' ? 'healthy' : 'needs attention'}** — ` +
      `${totals.projects} project(s): ${totals.healthy} healthy, ${totals.needsAttention} needing attention; ` +
      `${totals.findings} finding(s).`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

async function main() {
  const parsed = parseAuditArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  const report = await runAudit(parsed);
  if (parsed.format === 'json') {
    console.log(JSON.stringify(report, null, 2));
  } else if (parsed.format === 'markdown') {
    console.log(formatMarkdownReport(report));
  } else {
    printHumanReport(report);
  }
}

function invokedAsMainScript() {
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (invokedAsMainScript()) {
  try {
    await main();
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Error: ${sanitizeTerminal(error.message)}`);
      console.error(USAGE);
      process.exitCode = 2;
    } else {
      console.error(`Error: ${formatError(error)}`);
      process.exitCode = 1;
    }
  }
}
