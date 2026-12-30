export const DEFAULT_NO_PROGRESS_STALL_MS = 15 * 60 * 1000;
export const DEFAULT_UNACKED_DIRECTIVE_STALL_MS = 5 * 60 * 1000;

const TASK_DIRECTIVE_KINDS = [
  'direction_change',
  'constraint',
  'clarification',
  'pause',
  'resume',
  'priority',
] as const;

export type TaskDirectiveKind = (typeof TASK_DIRECTIVE_KINDS)[number];

export interface TaskExecutionContext {
  branch: string | null;
  worktree: string | null;
  machine: string | null;
  hostname: string | null;
  commitSha: string | null;
  prUrl: string | null;
  updatedAt: string;
}

export interface TaskExecutionPatch {
  branch?: string | null;
  worktree?: string | null;
  machine?: string | null;
  hostname?: string | null;
  commitSha?: string | null;
  prUrl?: string | null;
}

export interface TaskProgressEntry {
  id: string;
  seq: number;
  stage: string | null;
  summary: string;
  percent: number | null;
  blockers: string[];
  execution: TaskExecutionContext | null;
  agent: string | null;
  nodeId: string;
  createdAt: string;
}

export interface TaskDirective {
  id: string;
  seq: number;
  kind: TaskDirectiveKind;
  summary: string;
  details: string | null;
  requiresAck: boolean;
  issuedBy: string | null;
  issuedByNodeId: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedByNodeId: string | null;
  ackNote: string | null;
}

export interface TaskHandoffPacket {
  id: string;
  seq: number;
  fromAgent: string | null;
  fromNodeId: string;
  toAgent: string | null;
  toNodeId: string | null;
  reason: string | null;
  summary: string;
  nextSteps: string[];
  blockers: string[];
  execution: TaskExecutionContext | null;
  failedApproaches?: TaskFailedApproach[];
  createdAt: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  acceptedByNodeId: string | null;
}

export interface TaskFailedApproach {
  id: string;
  seq: number;
  approach: string;
  result: string;
  evidence: string | null;
  recordedBy: string | null;
  recordedByNodeId: string | null;
  createdAt: string;
}

export interface TaskReadiness {
  ready: boolean;
  reason: string | null;
}

export function assessTaskReadiness(task: {
  title?: string | null;
  description?: string | null;
  ready?: boolean | null;
  successCriteria?: string | null;
  goal?: string | null;
}): TaskReadiness {
  if (task.ready === false) {
    return { ready: false, reason: 'Task is explicitly marked not ready' };
  }
  const text = `${task.description ?? ''}\n${task.successCriteria ?? ''}\n${task.goal ?? ''}`;
  const hasGoal = /\b(goal|objective)\b\s*:/i.test(text) || (task.goal ?? '').trim().length > 0;
  const hasSuccess =
    /\b(success|acceptance|done when|criteria)\b\s*:/i.test(text) ||
    (task.successCriteria ?? '').trim().length > 0;
  if (hasGoal && hasSuccess) return { ready: true, reason: null };
  // Backward-compatible fallback: a substantial description counts as ready.
  const desc = (task.description ?? '').trim();
  if (desc.length >= 40) return { ready: true, reason: null };
  return { ready: false, reason: 'Task lacks explicit goal/success criteria in description' };
}

type TaskStallReason = 'lease_expired' | 'no_progress' | 'unacked_directive' | 'blocked';

export interface TaskStallAssessment {
  stalled: boolean;
  reasons: TaskStallReason[];
  staleLease: boolean;
  msSinceLastProgress: number | null;
  oldestUnackedDirectiveMs: number | null;
  unackedDirectiveCount: number;
  activeBlockers: string[];
  assessedAt: string;
}

export interface TaskCoordinationSummary {
  execution: TaskExecutionContext | null;
  lastProgressAt: string | null;
  latestProgress: TaskProgressEntry | null;
  progressCount: number;
  directivesCount: number;
  unackedDirectives: TaskDirective[];
  pendingHandoff: TaskHandoffPacket | null;
  handoffCount: number;
  stall: TaskStallAssessment;
}

export interface StallAssessmentOptions {
  nowMs?: number;
  noProgressMs?: number;
  unackedDirectiveMs?: number;
  staleLease?: boolean;
}

export interface CoordinatableTaskLike {
  id: string;
  title: string;
  status: string;
  assignedAgent?: string | null;
  assignedNodeId?: string | null;
  claimedAt?: string | null;
  leaseExpiresAt?: string | null;
  stale?: boolean;
  execution?: TaskExecutionContext | null;
  lastProgressAt?: string | null;
  progress?: TaskProgressEntry[];
  directives?: TaskDirective[];
  handoffs?: TaskHandoffPacket[];
  pendingHandoff?: TaskHandoffPacket | null;
}

export interface ProjectCoordinationStatus {
  projectId: string;
  assessedAt: string;
  thresholds: {
    noProgressMs: number;
    unackedDirectiveMs: number;
  };
  totals: {
    claimed: number;
    stalled: number;
    withUnackedDirectives: number;
    pendingHandoffs: number;
    blocked: number;
  };
  stalledTasks: Array<{
    taskId: string;
    title: string;
    status: string;
    assignedAgent: string | null;
    assignedNodeId: string | null;
    execution: TaskExecutionContext | null;
    stall: TaskStallAssessment;
  }>;
  unackedDirectiveTasks: Array<{
    taskId: string;
    title: string;
    assignedAgent: string | null;
    unackedCount: number;
    oldestUnackedMs: number | null;
    directives: TaskDirective[];
  }>;
  pendingHandoffs: Array<{
    taskId: string;
    title: string;
    status: string;
    handoff: TaskHandoffPacket;
  }>;
}

const DIRECTIVE_KIND_SET = new Set<string>(TASK_DIRECTIVE_KINDS);

export function isTaskDirectiveKind(value: unknown): value is TaskDirectiveKind {
  return typeof value === 'string' && DIRECTIVE_KIND_SET.has(value);
}

function cleanOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function normalizeStringList(raw: unknown, maxItems = 25, maxLen = 400): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? raw.split(',')
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed === '') {
      continue;
    }
    let normalized = trimmed;
    if (trimmed.length > maxLen) {
      if (maxLen < 1) {
        continue;
      }
      normalized = `${trimmed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
    }
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= maxItems) {
      break;
    }
  }
  return out;
}

export function mergeExecutionContext(
  existing: TaskExecutionContext | null | undefined,
  patch: TaskExecutionPatch | null | undefined,
  nowIso: string,
): TaskExecutionContext | null {
  if (!patch) {
    return existing ?? null;
  }
  const branch = cleanOptionalString(patch.branch);
  const worktree = cleanOptionalString(patch.worktree);
  const machine = cleanOptionalString(patch.machine);
  const hostname = cleanOptionalString(patch.hostname);
  const commitSha = cleanOptionalString(patch.commitSha);
  const prUrl = cleanOptionalString(patch.prUrl);

  const hasAnyPatch =
    branch !== undefined ||
    worktree !== undefined ||
    machine !== undefined ||
    hostname !== undefined ||
    commitSha !== undefined ||
    prUrl !== undefined;

  if (!hasAnyPatch) {
    return existing ?? null;
  }

  const merged: TaskExecutionContext = {
    branch: branch !== undefined ? branch : (existing?.branch ?? null),
    worktree: worktree !== undefined ? worktree : (existing?.worktree ?? null),
    machine: machine !== undefined ? machine : (existing?.machine ?? null),
    hostname: hostname !== undefined ? hostname : (existing?.hostname ?? null),
    commitSha: commitSha !== undefined ? commitSha : (existing?.commitSha ?? null),
    prUrl: prUrl !== undefined ? prUrl : (existing?.prUrl ?? null),
    updatedAt: nowIso,
  };

  if (
    merged.branch === null &&
    merged.worktree === null &&
    merged.machine === null &&
    merged.hostname === null &&
    merged.commitSha === null &&
    merged.prUrl === null
  ) {
    return null;
  }
  return merged;
}

export function getUnackedDirectives(
  directives: readonly TaskDirective[] | undefined,
): TaskDirective[] {
  if (!Array.isArray(directives) || directives.length === 0) {
    return [];
  }
  return directives.filter((entry) => entry.requiresAck && entry.acknowledgedAt === null);
}

export function assessTaskStall(
  task: CoordinatableTaskLike,
  options: StallAssessmentOptions = {},
): TaskStallAssessment {
  const nowMs = options.nowMs ?? Date.now();
  const assessedAt = new Date(nowMs).toISOString();
  const noProgressMs = options.noProgressMs ?? DEFAULT_NO_PROGRESS_STALL_MS;
  const unackedDirectiveMs = options.unackedDirectiveMs ?? DEFAULT_UNACKED_DIRECTIVE_STALL_MS;

  const progress = Array.isArray(task.progress) ? task.progress : [];
  const latestProgress = progress.length > 0 ? (progress[progress.length - 1] ?? null) : null;
  const activeBlockers = latestProgress ? [...latestProgress.blockers] : [];
  const unacked = getUnackedDirectives(task.directives);

  let oldestUnackedDirectiveMs: number | null = null;
  for (const directive of unacked) {
    const createdMs = Date.parse(directive.createdAt);
    if (Number.isFinite(createdMs)) {
      const age = Math.max(0, nowMs - createdMs);
      if (oldestUnackedDirectiveMs === null || age > oldestUnackedDirectiveMs) {
        oldestUnackedDirectiveMs = age;
      }
    }
  }

  if (task.status !== 'claimed') {
    return {
      stalled: false,
      reasons: [],
      staleLease: false,
      msSinceLastProgress: null,
      oldestUnackedDirectiveMs,
      unackedDirectiveCount: unacked.length,
      activeBlockers,
      assessedAt,
    };
  }

  const reasons: TaskStallReason[] = [];
  const staleLease =
    options.staleLease !== undefined
      ? options.staleLease
      : task.stale === true ||
        (typeof task.leaseExpiresAt === 'string' &&
          Number.isFinite(Date.parse(task.leaseExpiresAt)) &&
          Date.parse(task.leaseExpiresAt) <= nowMs);

  if (staleLease) {
    reasons.push('lease_expired');
  }

  // Anchor on the latest valid claim/progress timestamp so a fresh claimant
  // is not blamed for silence that predates the current claim. lastProgressAt
  // is never cleared on release/reclaim, so it may be older than claimedAt.
  let progressAnchorMs: number | null = null;
  for (const candidate of [task.claimedAt, task.lastProgressAt, latestProgress?.createdAt]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      continue;
    }
    const candidateMs = Date.parse(candidate);
    if (
      Number.isFinite(candidateMs) &&
      (progressAnchorMs === null || candidateMs > progressAnchorMs)
    ) {
      progressAnchorMs = candidateMs;
    }
  }

  let msSinceLastProgress: number | null = null;
  if (progressAnchorMs !== null) {
    msSinceLastProgress = Math.max(0, nowMs - progressAnchorMs);
    if (msSinceLastProgress >= noProgressMs) {
      reasons.push('no_progress');
    }
  }

  if (oldestUnackedDirectiveMs !== null && oldestUnackedDirectiveMs >= unackedDirectiveMs) {
    reasons.push('unacked_directive');
  }

  if (activeBlockers.length > 0) {
    reasons.push('blocked');
  }

  return {
    stalled: reasons.length > 0,
    reasons,
    staleLease,
    msSinceLastProgress,
    oldestUnackedDirectiveMs,
    unackedDirectiveCount: unacked.length,
    activeBlockers,
    assessedAt,
  };
}

export function summarizeTaskCoordination(
  task: CoordinatableTaskLike,
  options: StallAssessmentOptions = {},
): TaskCoordinationSummary {
  const progress = Array.isArray(task.progress) ? task.progress : [];
  const directives = Array.isArray(task.directives) ? task.directives : [];
  const handoffs = Array.isArray(task.handoffs) ? task.handoffs : [];
  const latestProgress = progress.length > 0 ? (progress[progress.length - 1] ?? null) : null;
  const unackedDirectives = getUnackedDirectives(directives);
  const stall = assessTaskStall(task, options);

  return {
    execution: task.execution ?? null,
    lastProgressAt: task.lastProgressAt ?? latestProgress?.createdAt ?? null,
    latestProgress,
    progressCount: progress.length,
    directivesCount: directives.length,
    unackedDirectives,
    pendingHandoff: task.pendingHandoff ?? null,
    handoffCount: handoffs.length,
    stall,
  };
}

export function computeProjectCoordinationStatus(
  projectId: string,
  tasks: readonly CoordinatableTaskLike[],
  options: StallAssessmentOptions = {},
): ProjectCoordinationStatus {
  const nowMs = options.nowMs ?? Date.now();
  const noProgressMs = options.noProgressMs ?? DEFAULT_NO_PROGRESS_STALL_MS;
  const unackedDirectiveMs = options.unackedDirectiveMs ?? DEFAULT_UNACKED_DIRECTIVE_STALL_MS;
  const assessedAt = new Date(nowMs).toISOString();

  let claimed = 0;
  let blocked = 0;
  const stalledTasks: ProjectCoordinationStatus['stalledTasks'] = [];
  const unackedDirectiveTasks: ProjectCoordinationStatus['unackedDirectiveTasks'] = [];
  const pendingHandoffs: ProjectCoordinationStatus['pendingHandoffs'] = [];

  for (const task of tasks) {
    if (task.status === 'claimed') {
      claimed += 1;
    }
    const stall = assessTaskStall(task, {
      nowMs,
      noProgressMs,
      unackedDirectiveMs,
    });
    if (stall.reasons.includes('blocked')) {
      blocked += 1;
    }
    if (stall.stalled) {
      stalledTasks.push({
        taskId: task.id,
        title: task.title,
        status: task.status,
        assignedAgent: task.assignedAgent ?? null,
        assignedNodeId: task.assignedNodeId ?? null,
        execution: task.execution ?? null,
        stall,
      });
    }
    const unacked = getUnackedDirectives(task.directives);
    if (unacked.length > 0 && task.status !== 'completed' && task.status !== 'failed') {
      unackedDirectiveTasks.push({
        taskId: task.id,
        title: task.title,
        assignedAgent: task.assignedAgent ?? null,
        unackedCount: unacked.length,
        oldestUnackedMs: stall.oldestUnackedDirectiveMs,
        directives: unacked,
      });
    }
    if (task.pendingHandoff) {
      pendingHandoffs.push({
        taskId: task.id,
        title: task.title,
        status: task.status,
        handoff: task.pendingHandoff,
      });
    }
  }

  return {
    projectId,
    assessedAt,
    thresholds: {
      noProgressMs,
      unackedDirectiveMs,
    },
    totals: {
      claimed,
      stalled: stalledTasks.length,
      withUnackedDirectives: unackedDirectiveTasks.length,
      pendingHandoffs: pendingHandoffs.length,
      blocked,
    },
    stalledTasks,
    unackedDirectiveTasks,
    pendingHandoffs,
  };
}
