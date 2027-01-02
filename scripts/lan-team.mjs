#!/usr/bin/env node
/**
 * IntentMeans persistent self-replenishing Manager/Scout + Tiered Adaptive Supervisor.
 *
 * Supports tiered teams where non-Go AI subscriptions (Claude, Codex, Cursor)
 * act as managers/scouts and core engineering leads (tier:engineering), while
 * delegating small, well-bounded tasks (tier:small) to free/cheap OpenCode Go
 * builder workers.
 *
 * Subcommands:
 *   supervise  Continuously heartbeats the node, runs manager/scout replenishment
 *              when claimable work drops below a low-water mark, and manages
 *              tiered pools of autonomous CLI builder workers in isolated worktrees.
 *   scout      Run a single manager/scout replenishment pass for one project.
 *   status     Print the latest supervisor-status.json snapshot.
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { cpus, homedir, loadavg } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchUnreadMessages, markMessagesRead } from './lan-dm-shared.mjs';
import { findPriorWork, formatPriorWork } from './lan-prior-work.mjs';
import { normalizeLanBaseUrl } from './lan-shared.mjs';
import { isQuickExit, LaunchBackoff, taskRetryAtMs } from './lan-team-backoff.mjs';
import {
  buildMessagingSection,
  buildWakePrompt,
  MessageWatch,
  mayStillRun,
  newTeamSessionId,
  registerTeamAgent,
  TeamAgentRecords,
} from './lan-team-messages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const ENGINEERING_AGENTS = Object.freeze(['claude', 'codex', 'cursor']);
const ENGINEERING_AGENT_SET = new Set(ENGINEERING_AGENTS);

export const DEFAULT_SUPERVISOR_OPTIONS = Object.freeze({
  agent: 'opencode',
  opencodeModel: 'opencode-go/iceman-contributor-free',
  claudeModel: 'claude-opus-5-6',
  codexModel: '',
  cursorModel: '',
  minWorkers: 1,
  maxWorkers: 3,
  engineeringWorkers: 0,
  lowWaterMark: 4,
  maxOpenTasks: 8,
  maxOpenPrs: 10,
  scoutCooldownMs: 300_000,
  pollMs: 15_000,
  heartbeatMs: 30_000,
  leaseMs: 3_600_000,
  leaseRenewMs: 600_000,
  agentTimeoutMs: 3_600_000,
  scoutTimeoutMs: 600_000,
  maxLoadPerCpu: 0.85,
  scaleUpCooldownMs: 90_000,
  messagePollMs: 10_000,
  maxWakes: 5,
});

export function defaultModelForAgent(agentKind) {
  switch (String(agentKind || '').toLowerCase()) {
    case 'claude':
      return DEFAULT_SUPERVISOR_OPTIONS.claudeModel;
    case 'codex':
      return DEFAULT_SUPERVISOR_OPTIONS.codexModel;
    case 'cursor':
      return DEFAULT_SUPERVISOR_OPTIONS.cursorModel;
    default:
      return DEFAULT_SUPERVISOR_OPTIONS.opencodeModel;
  }
}

function expandHome(rawPath) {
  if (typeof rawPath !== 'string') return rawPath;
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/')) return path.join(homedir(), rawPath.slice(2));
  return rawPath;
}

function parseIntFlag(raw, name, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n)) throw new Error(`Invalid integer for --${name}: ${raw}`);
  return n;
}

function parseFloatFlag(raw, name, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number.parseFloat(String(raw));
  if (!Number.isFinite(n)) throw new Error(`Invalid number for --${name}: ${raw}`);
  return n;
}

function splitCsv(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeCapList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = item.trim().toLowerCase();
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

/**
 * Parse CLI arguments for lan-team.mjs.
 */
export function parseTeamArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  let command = null;
  const values = {};
  const repos = {};
  const booleans = new Set();

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('-')) {
      if (command === null) {
        command = arg;
      }
      continue;
    }
    if (arg === '--scout') {
      booleans.add('scout');
      continue;
    }
    if (arg === '--no-scout') {
      booleans.add('no-scout');
      continue;
    }
    if (arg === '--json') {
      booleans.add('json');
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      booleans.add('help');
      continue;
    }
    const eqIdx = arg.indexOf('=');
    let key;
    let val;
    if (eqIdx !== -1) {
      key = arg.slice(2, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else {
      key = arg.slice(2);
      val = args[i + 1];
      i += 1;
    }
    if (key === 'repo') {
      const sep = typeof val === 'string' ? val.indexOf('=') : -1;
      if (sep > 0) {
        repos[val.slice(0, sep).trim()] = expandHome(val.slice(sep + 1).trim());
      }
    } else {
      values[key] = val;
    }
  }

  return { command, values, repos, booleans };
}

/**
 * Classify a task into 'engineering' (kept by non-Go subscription leads) or
 * 'small' (delegated to free/cheap OpenCode Go workers).
 */
export function classifyTaskTier(task) {
  if (!task || typeof task !== 'object') return 'small';
  const caps = normalizeCapList([
    ...(Array.isArray(task.requiredCapabilities) ? task.requiredCapabilities : []),
    ...(Array.isArray(task.capabilities) ? task.capabilities : []),
    ...(Array.isArray(task.tags) ? task.tags : []),
  ]);
  if (caps.includes('tier:engineering')) return 'engineering';
  if (caps.includes('tier:small')) return 'small';
  const reqAgent = typeof task.requiredAgent === 'string' ? task.requiredAgent.toLowerCase() : '';
  if (ENGINEERING_AGENT_SET.has(reqAgent)) return 'engineering';
  const prefAgent =
    typeof task.preferredAgent === 'string' ? task.preferredAgent.toLowerCase() : '';
  if (ENGINEERING_AGENT_SET.has(prefAgent)) return 'engineering';
  return 'small';
}

/**
 * Return true if a task is open, unassigned, ready, and matches the requested
 * tier. A task that recently came back with a failure note has to wait.
 */
export function isTaskEligibleForTier(task, tier, nowMs = Date.now()) {
  if (!task || typeof task !== 'object') return false;
  if (task.status !== 'open' && task.status !== 'pending') return false;
  if (task.assignedNodeId !== null && task.assignedNodeId !== undefined) return false;
  if (task.ready === false) return false;
  if (nowMs < taskRetryAtMs(task)) return false;
  if (!tier) return true;
  return classifyTaskTier(task) === tier;
}

/**
 * Select the highest-priority claimable task for a given tier and agentKind.
 */
export function selectNextTaskForTier(tasks, tier, agentKind = '') {
  if (!Array.isArray(tasks)) return null;
  const normalizedAgent = String(agentKind || '').toLowerCase();
  const candidates = tasks.filter((task) => {
    if (!isTaskEligibleForTier(task, tier)) return false;
    const reqAgent = typeof task.requiredAgent === 'string' ? task.requiredAgent.toLowerCase() : '';
    if (reqAgent && normalizedAgent && reqAgent !== normalizedAgent) return false;
    return true;
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const aPref =
      normalizedAgent && String(a.preferredAgent || '').toLowerCase() === normalizedAgent ? 1 : 0;
    const bPref =
      normalizedAgent && String(b.preferredAgent || '').toLowerCase() === normalizedAgent ? 1 : 0;
    if (aPref !== bPref) return bPref - aPref;
    const aPri = typeof a.priority === 'number' ? a.priority : 0;
    const bPri = typeof b.priority === 'number' ? b.priority : 0;
    if (aPri !== bPri) return bPri - aPri;
    const aCreated = Date.parse(a.createdAt || '') || 0;
    const bCreated = Date.parse(b.createdAt || '') || 0;
    return aCreated - bCreated;
  });
  return candidates[0];
}

/**
 * Count tasks that are genuinely open and eligible for autonomous claiming
 * (excludes deferred, hold, claimed, completed, failed, cancelled, assigned,
 * and ready === false tasks). Optionally filters by tier ('small' | 'engineering').
 */
export function countClaimableTasks(tasks, tier, nowMs = Date.now()) {
  if (!Array.isArray(tasks)) return 0;
  let count = 0;
  for (const task of tasks) {
    if (isTaskEligibleForTier(task, tier, nowMs)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Determine whether the intent-to-task scout should run for a project and how
 * many tasks it may create (capped to avoid flooding the queue). It also waits
 * while `openPrCount` is at `maxOpenPrs`, so building cannot outrun review. An
 * unknown count (null) does not block.
 */
export function shouldScoutReplenish({
  tasks,
  lowWaterMark = DEFAULT_SUPERVISOR_OPTIONS.lowWaterMark,
  maxOpenTasks = DEFAULT_SUPERVISOR_OPTIONS.maxOpenTasks,
  lastScoutAtMs = 0,
  nowMs = Date.now(),
  scoutCooldownMs = DEFAULT_SUPERVISOR_OPTIONS.scoutCooldownMs,
  openPrCount = null,
  maxOpenPrs = DEFAULT_SUPERVISOR_OPTIONS.maxOpenPrs,
}) {
  // Tasks waiting after a failure count too, or failing work would only bring in more tasks.
  const claimableCount = countClaimableTasks(tasks, undefined, Number.POSITIVE_INFINITY);
  if (claimableCount >= lowWaterMark) {
    return { shouldRun: false, claimableCount, budget: 0, reason: 'above_low_water_mark' };
  }
  if (lastScoutAtMs > 0 && nowMs - lastScoutAtMs < scoutCooldownMs) {
    return { shouldRun: false, claimableCount, budget: 0, reason: 'cooldown_active' };
  }
  const headroom = Math.max(0, maxOpenTasks - claimableCount);
  const budget = Math.min(4, headroom);
  if (budget <= 0) {
    return { shouldRun: false, claimableCount, budget: 0, reason: 'at_max_open_cap' };
  }
  if (openPrCount !== null && openPrCount >= maxOpenPrs) {
    return { shouldRun: false, claimableCount, budget: 0, reason: 'pr_backlog' };
  }
  return { shouldRun: true, claimableCount, budget, reason: 'below_low_water_mark' };
}

/**
 * Pure adaptive concurrency controller.
 * Steps concurrency up gradually when claimable work is waiting and machine
 * load / failure / conflict signals are healthy; throttles back when load,
 * merge conflicts, or failures spike.
 */
export function computeAdaptiveTargetConcurrency({
  currentTarget,
  activeWorkers = 0,
  claimableTasks = 0,
  minWorkers = DEFAULT_SUPERVISOR_OPTIONS.minWorkers,
  maxWorkers = DEFAULT_SUPERVISOR_OPTIONS.maxWorkers,
  load1m = 0,
  cpuCount = 8,
  maxLoadPerCpu = DEFAULT_SUPERVISOR_OPTIONS.maxLoadPerCpu,
  recentSuccesses = 0,
  recentFailures = 0,
  recentConflicts = 0,
  lastScaleUpAtMs = 0,
  nowMs = Date.now(),
  scaleUpCooldownMs = DEFAULT_SUPERVISOR_OPTIONS.scaleUpCooldownMs,
}) {
  const floor = Math.max(0, minWorkers);
  const ceiling = Math.max(floor, maxWorkers);
  const clamped = Math.max(floor, Math.min(ceiling, currentTarget));
  const loadPerCpu = cpuCount > 0 ? load1m / cpuCount : 0;

  if (loadPerCpu > maxLoadPerCpu * 1.25) {
    const emergencyFloor = Math.min(floor, 1);
    const nextTarget = Math.max(emergencyFloor, clamped - 1);
    return {
      nextTarget,
      action: nextTarget < clamped ? 'scale_down' : 'hold',
      reason: 'extreme_load',
    };
  }

  if (loadPerCpu > maxLoadPerCpu) {
    const nextTarget = Math.max(floor, clamped - 1);
    return {
      nextTarget,
      action: nextTarget < clamped ? 'scale_down' : 'hold',
      reason: 'high_load',
    };
  }

  if (recentConflicts >= 2) {
    const nextTarget = Math.max(floor, clamped - 1);
    return {
      nextTarget,
      action: nextTarget < clamped ? 'scale_down' : 'hold',
      reason: 'high_conflicts',
    };
  }

  if (recentFailures >= 2 && recentFailures > recentSuccesses) {
    const nextTarget = Math.max(floor, clamped - 1);
    return {
      nextTarget,
      action: nextTarget < clamped ? 'scale_down' : 'hold',
      reason: 'high_failure_rate',
    };
  }

  const cooldownElapsed = lastScaleUpAtMs === 0 || nowMs - lastScaleUpAtMs >= scaleUpCooldownMs;
  if (
    claimableTasks > activeWorkers &&
    clamped < ceiling &&
    loadPerCpu <= maxLoadPerCpu * 0.8 &&
    cooldownElapsed
  ) {
    return {
      nextTarget: Math.min(ceiling, clamped + 1),
      action: 'scale_up',
      reason: 'queue_demand',
    };
  }

  return {
    nextTarget: clamped,
    action: 'hold',
    reason: claimableTasks <= activeWorkers ? 'no_extra_demand' : 'steady',
  };
}

/**
 * Extract the last GitHub PR URL printed in agent output, if any.
 */
export function parsePrUrlFromOutput(text) {
  if (typeof text !== 'string' || text === '') return null;
  const matches = text.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g);
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1];
}

function buildClaudeArgs({ prompt, model, sessionId, resume }) {
  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'bypassPermissions',
    '--settings',
    '{"autoMemoryEnabled": false}',
  ];
  if (sessionId) {
    args.push(resume ? '--resume' : '--session-id', sessionId);
  }
  if (model) {
    args.push('--model', model);
  }
  return args;
}

/**
 * Build the executable, arguments, and environment overrides for a CLI agent runner.
 * Supports: claude, codex, cursor, and opencode.
 */
export function buildAgentCommand({
  agentKind,
  model = '',
  prompt,
  cwd,
  direnvDir = '',
  homeDir = homedir(),
  sessionId = null,
  resume = false,
}) {
  const kind = String(agentKind || 'opencode').toLowerCase();
  const envOverrides = {
    MISE_TRUSTED_CONFIG_PATHS: cwd,
  };
  const deleteEnv = [];

  if (kind === 'claude') {
    deleteEnv.push('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN');
    envOverrides.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    const args = buildClaudeArgs({ prompt, model, sessionId, resume });
    return {
      bin: path.join(homeDir, '.local', 'bin', 'claude'),
      args,
      envOverrides,
      deleteEnv,
    };
  }

  if (kind === 'codex') {
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color',
      'never',
      '-s',
      'danger-full-access',
      '-c',
      'approval_policy="never"',
      '-C',
      cwd,
    ];
    if (model) {
      args.push('--model', model);
    }
    args.push(prompt);
    return {
      bin: path.join(homeDir, '.local', 'bin', 'codex'),
      args,
      envOverrides,
      deleteEnv,
    };
  }

  if (kind === 'cursor') {
    const args = ['-p', '--trust', '--force', '--output-format', 'text', '--workspace', cwd];
    if (model) {
      args.push('--model', model);
    }
    args.push(prompt);
    return {
      bin: path.join(homeDir, '.local', 'bin', 'cursor-agent'),
      args,
      envOverrides,
      deleteEnv,
    };
  }

  const opencodeBin = path.join(homeDir, '.opencode', 'bin', 'opencode');
  const resolvedModel = model || DEFAULT_SUPERVISOR_OPTIONS.opencodeModel;
  // OpenCode creates the session when the id is new and resumes it otherwise.
  const opencodeArgs = [
    '--standalone',
    'run',
    '--auto',
    '--model',
    resolvedModel,
    ...(sessionId ? ['--session', sessionId] : []),
    prompt,
  ];
  if (direnvDir) {
    return {
      bin: 'direnv',
      args: ['exec', direnvDir, opencodeBin, ...opencodeArgs],
      envOverrides,
      deleteEnv,
    };
  }
  return {
    bin: opencodeBin,
    args: opencodeArgs,
    envOverrides,
    deleteEnv,
  };
}

/**
 * Build the arguments for client.heartbeat(agents, options) with accurate
 * discovered agents, active concurrent agent slot count, and tier capabilities.
 */
export function buildHeartbeatPayload({
  kernel,
  configuredAgents = [],
  activeAgentCount = 0,
  capabilities = [],
  cpuCount = cpus().length || 1,
  load1m = loadavg()[0] || 0,
}) {
  let agents = [];
  if (kernel && typeof kernel.detectLocalAgents === 'function') {
    try {
      const report = kernel.detectLocalAgents();
      if (Array.isArray(report?.agents)) {
        agents = report.agents;
      } else if (Array.isArray(report)) {
        agents = report;
      }
    } catch {
      agents = [];
    }
  }
  if (agents.length === 0 && Array.isArray(configuredAgents) && configuredAgents.length > 0) {
    const seen = new Set();
    for (const id of configuredAgents) {
      if (typeof id !== 'string' || !id.trim()) continue;
      const norm = id.trim().toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      agents.push({ id: norm, installed: true, signedIn: true, canDelegate: true });
    }
  }

  let capacity;
  if (kernel && typeof kernel.readMachineCapacitySnapshot === 'function') {
    try {
      capacity = {
        ...kernel.readMachineCapacitySnapshot(),
        activeSlots: activeAgentCount,
      };
    } catch {
      capacity = undefined;
    }
  }
  if (!capacity) {
    capacity = {
      cpuCount,
      loadAvg1m: load1m,
      activeSlots: activeAgentCount,
      waitingJobs: 0,
      quiesced: false,
      pools: [],
    };
  }

  const normalizedCaps = normalizeCapList(capabilities);
  const options = {
    capacity,
    ...(normalizedCaps.length > 0 ? { capabilities: normalizedCaps } : {}),
  };
  return { agents, options };
}

/**
 * Rules that decide which size of task the scout creates. A lane that only ever
 * gets small tasks drifts into small fixes, so a free engineering slot is filled
 * first. Work in progress holds its slot, or the scout would queue a rival while
 * it runs; an expired claim does not. `engineeringSlots` is 0 when this
 * supervisor runs no engineering lane, where another machine may still have one.
 */
function scoutSizeRules(engineeringSlots, openTasks) {
  if (engineeringSlots <= 0) {
    return [
      '- Create at most 1 tier:engineering task per pass, only for genuine core engineering work.',
    ];
  }
  const taken = openTasks.filter((t) => classifyTaskTier(t) === 'engineering' && !t.stale).length;
  const fillLane =
    taken >= engineeringSlots
      ? `- The engineering lane is full (${taken} tier:engineering task(s) running or waiting). Create no more of them in this pass.`
      : '- The engineering lane has a free slot. Look for a tier:engineering task FIRST, before you consider any small task. Create at most 1, and none if the Intent asks for nothing of that size.';
  return [
    fillLane,
    '- A tier:engineering task delivers one working capability that an Intent asks for, usually across several files or packages, in one PR that a person can review in one sitting. State what must work when it is done and a fault its tests must catch. Never bundle unrelated small fixes to reach that size.',
    '- Create a tier:small task only when it finishes or unblocks the work an Intent is on now, or fixes a bug that loses data, blocks a user or weakens security. Name that work or bug in the description.',
  ];
}

/**
 * Build the prompt for the read-only Engineering Manager / Intent-to-Task Scout agent.
 */
export function buildScoutPrompt({
  project,
  missionText,
  openTasks = [],
  deferredTasks = [],
  recentCommits = '',
  openPrs = '',
  rejectedPrs = '',
  mergedPrs = '',
  budget = 3,
  configPath,
  clientScriptPath,
  planScriptPath = '',
  repoRoot = '',
  scoutAgent = 'claude',
  engineeringAgent = 'claude',
  engineeringSlots = 0,
}) {
  const openSummary =
    openTasks.length === 0
      ? '(none)'
      : openTasks
          .map(
            (t) =>
              `- [${t.id}] (p=${t.priority ?? 0}, tier=${classifyTaskTier(t)}, intent=${t.intentId ?? 'none'}) ${t.title}`,
          )
          .join('\n');
  const deferredSummary =
    deferredTasks.length === 0
      ? '(none)'
      : deferredTasks.map((t) => `- [${t.id}] (${t.status}) ${t.title}`).join('\n');
  // With a local repo, tasks are only created after a check for earlier work.
  const createCommand = repoRoot
    ? `node ${planScriptPath} --repo ${repoRoot} -- --config ${configPath}`
    : `node ${clientScriptPath} --config ${configPath} task-create`;
  const engPreferred =
    engineeringAgent || (ENGINEERING_AGENT_SET.has(scoutAgent) ? scoutAgent : 'claude');

  return [
    `You are an autonomous Engineering Manager & Intent-to-Task Scout (${scoutAgent}) for project "${project}" in IntentMeans.`,
    'Your job is to inspect the project Intent hierarchy, recent git commits, open PRs, and existing tasks,',
    `then create up to ${budget} concrete, non-overlapping, measurable, intent-linked tasks and route each task to the right tier:`,
    '- **Delegated Small Tasks (tier:small -> OpenCode Go):** single-file fixes, doc/config/cache tweaks, lint/type hygiene, small CLI ergonomics.',
    `- **Core Engineering / Large Tasks (tier:engineering -> ${engPreferred} / non-Go subscription lead):** multi-package refactors, architecture changes, subtle concurrency/Metal/kernel bugs, complex cross-module design.`,
    '',
    '## Hard Rules',
    '- DO NOT edit, create, or delete any files in any git repository. You are read-only on code.',
    '- Every task MUST be linked to a real intent/outcome ID from the project model below using --intent <id>.',
    '- Never duplicate any existing open, claimed, or deferred task.',
    '- Never create hardware-gated tasks (e.g. Quest 3 headset tests) as open claimable tasks.',
    '- Each task should be completable in a single focused PR with clear acceptance criteria and test verification.',
    '- Prefer tasks that touch non-overlapping files/modules so parallel builder workers do not conflict.',
    '- Creating no tasks is a good result. Never create a task just to keep workers busy.',
    '- Every task must fix a problem that can happen in the running product or add something the Intent asks for. Name the file and line, and how a user or caller reaches it. If you cannot, do not create the task.',
    '- Never create a task that only adds tests, unless it covers a bug that has already happened; name that bug.',
    '- Never repeat work from an open PR or from a PR that was closed without merging. Those were rejected.',
    ...scoutSizeRules(engineeringSlots, openTasks),
    '',
    '## How to Create Each Task',
    repoRoot
      ? 'Before creating a task, confirm in the current code on origin/main that the problem is still there. The command below looks for the same work on main and in open, merged and closed PRs. If it finds any, it creates nothing and lists it. Read that work. Only if something is still missing, run the command again with --new-because "<what is missing and where you checked>" placed before the --.'
      : '',
    '### For a small task delegated to OpenCode Go:',
    `${createCommand} --project ${project} --intent <INTENT_ID> --priority <30-75> --require-cap tier:small --prefer-agent opencode --title "<concise title>" --description "<clear goal, files/module hints, acceptance criteria, and test command>"`,
    '',
    `### For a large / core engineering task kept for non-Go subscription leads (${engPreferred}):`,
    `${createCommand} --project ${project} --intent <INTENT_ID> --priority <55-85> --require-cap tier:engineering --prefer-agent ${engPreferred} --title "<concise title>" --description "<clear goal, architecture/files hints, acceptance criteria, and test command>"`,
    '',
    repoRoot
      ? `## Local Repo (read-only inspection via git -C ${repoRoot} or reading files)
${repoRoot}`
      : '',
    '',
    '## Project Intent & Model Summary',
    missionText || '(unavailable)',
    '',
    '## Existing Open/Claimed Tasks (do NOT duplicate)',
    openSummary,
    '',
    '## Existing Deferred/Hold Tasks (do NOT duplicate or un-defer)',
    deferredSummary,
    '',
    '## Recent Commits on origin/main',
    recentCommits || '(unavailable)',
    '',
    '## Currently Open PRs',
    openPrs || '(none)',
    '',
    '## Recently Merged PRs (done: do NOT recreate)',
    mergedPrs || '(none)',
    '',
    '## PRs Closed Without Merging (rejected: do NOT recreate)',
    rejectedPrs || '(none)',
    '',
    `Create between 0 and ${budget} high-value, non-overlapping, tier-classified tasks now, then print a short summary of the task IDs and tiers you created, or say that nothing was worth creating.`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

/** What earlier workers on the task ran into, newest last. */
function failureNotesSection(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return '';
  const lines = notes
    .slice(-5)
    .map((note) =>
      `- ${note.createdAt}: ${note.approach}\n  Result: ${note.result}`.slice(0, 1200),
    );
  return `## What Failed Before\nDo not repeat these. Start from what they found:\n${lines.join('\n')}\n`;
}

/**
 * Build the prompt for an autonomous builder worker operating in an isolated worktree.
 */
export function buildWorkerPrompt({
  project,
  task,
  taskContextJson = '',
  worktreePath,
  branchName,
  machine,
  workerId,
  agentKind,
  tier = 'small',
  configPath,
  clientScriptPath,
  coordScriptPath,
  dmScriptPath,
  agentId = null,
  messages = [],
  restartable = false,
  priorWork = '',
}) {
  return [
    `You are autonomous builder worker ${workerId} (${agentKind}, tier=${tier} on ${machine}) executing an IntentMeans task.`,
    '',
    '## Assignment',
    `- Project: ${project}`,
    `- Task ID: ${task.id}`,
    `- Tier: ${tier}`,
    `- Intent ID: ${task.intentId ?? 'none'}`,
    `- Title: ${task.title}`,
    `- Isolated Worktree: ${worktreePath}`,
    `- Git Branch: ${branchName}`,
    '',
    '## Task Description',
    task.description || '(no description provided)',
    '',
    failureNotesSection(task.failedApproaches),
    priorWork
      ? `## Recent Work on the Same Files\nCheck first whether one of these already did this task:\n${priorWork}\n`
      : '',
    taskContextJson ? `## IntentMeans Task Context\n${taskContextJson.slice(0, 6000)}` : '',
    '',
    '## Safety & Environment Rules (MANDATORY)',
    `1. Start EVERY shell command with: cd ${worktreePath} || exit 1`,
    '2. Set export MISE_TRUSTED_CONFIG_PATHS="$PWD" before running mise/node/pnpm.',
    '3. NEVER modify any primary working copy outside your assigned worktree.',
    '4. NEVER run mise trust, pnpm hooks:install, git clean, git reset --hard, or git commit --no-verify.',
    '5. Never print secrets or tokens.',
    '',
    agentId
      ? `${buildMessagingSection({ dmScriptPath, configPath, project, agentId, messages, restartable })}\n`
      : '',
    '## Execution Steps',
    '1. Inspect the relevant code and tests inside your worktree.',
    '2. Implement the smallest, cleanest fix/feature that fully satisfies the task and its parent Intent.',
    '3. Add or update unit/integration tests and run targeted tests, typecheck, and lint until green.',
    '   Never add an entry to a list of exceptions to a check, or write code that hides from a check. Test through the public interface instead.',
    '   If the problem cannot happen in the running product, or main already fixes it, do not open a PR: run task-complete with a --summary that says so and why.',
    '4. Commit your changes on your branch, push to origin, and open a GitHub PR with gh pr create.',
    '5. Record progress and link the PR in IntentMeans:',
    `   node ${coordScriptPath} progress --config ${configPath} --project ${project} --task ${task.id} --stage pr_opened --machine ${machine} --agent ${agentKind} --summary "Opened PR <URL>"`,
    `   node ${clientScriptPath} --config ${configPath} task-link --project ${project} --task ${task.id} --prs "<PR_URL>"`,
    `   node ${clientScriptPath} --config ${configPath} task-complete --project ${project} --task ${task.id} --summary "Implemented and opened PR <PR_URL>; tests passed."`,
    '6. If you uncover concrete adjacent follow-up work, file it in IntentMeans with task-create linked to the same --intent (use --require-cap tier:small --prefer-agent opencode for small delegated work, or --require-cap tier:engineering for complex engineering work).',
    '7. If you cannot complete the task cleanly, release it using task-release. Its --reason is required and the next worker reads it: say what you tried, what stopped you, and what to do differently. Name any branch or commit worth keeping.',
  ]
    .filter(Boolean)
    .join('\n');
}

async function loadKernel() {
  const kernelEntry = path.join(REPO_ROOT, 'packages', 'kernel', 'dist', 'index.js');
  if (!existsSync(kernelEntry)) {
    throw new Error(
      `@intentmeans/kernel is not built at ${kernelEntry}. Run pnpm --filter @intentmeans/kernel build first.`,
    );
  }
  return import(kernelEntry);
}

function readNodeConfig(configPath) {
  const resolved = path.resolve(expandHome(configPath || '~/.intentmeans/lan-node.json'));
  const raw = JSON.parse(readFileSync(resolved, 'utf8'));
  return { resolved, raw };
}

function createClient(kernel, configPath) {
  const { resolved, raw } = readNodeConfig(configPath);
  const client = new kernel.LanTeamClient({
    serverUrl: normalizeLanBaseUrl(raw.serverUrl),
    nodeId: raw.nodeId,
    token: raw.token,
    tlsCertPem: raw.tlsCertPem,
    tlsFingerprint: raw.tlsFingerprint,
  });
  return { client, configPath: resolved, nodeConfig: raw };
}

// Resolve git by absolute path so a caller-supplied PATH cannot shadow it.
const GIT_BIN =
  ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', '/bin/git'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/git';

function safeExec(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    }).trim();
  } catch {
    return '';
  }
}

function spawnCliAgent({
  agentKind,
  model,
  prompt,
  cwd,
  logPath,
  direnvDir,
  sessionId = null,
  resume = false,
  extraEnv = {},
}) {
  mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'a');
  const cmd = buildAgentCommand({
    agentKind,
    model,
    prompt,
    cwd,
    direnvDir,
    sessionId,
    resume,
  });
  const env = {
    ...process.env,
    PATH: `${homedir()}/.local/bin:${homedir()}/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
    ...cmd.envOverrides,
    ...extraEnv,
  };
  for (const key of cmd.deleteEnv) {
    delete env[key];
  }

  const child = spawn(cmd.bin, cmd.args, {
    cwd,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  child.once('close', () => {
    try {
      closeSync(logFd);
    } catch {
      // ignore
    }
  });
  return child;
}

function writeStatusAtomic(statusPath, payload) {
  mkdirSync(path.dirname(statusPath), { recursive: true });
  const tmp = `${statusPath}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmp, statusPath);
}

/** Open PRs in the repo, or null when gh cannot tell. Counts up to `limit`. */
function countOpenPrs(repoRoot, limit) {
  if (!repoRoot) return null;
  const out = safeExec(
    'gh',
    ['pr', 'list', '--limit', String(limit), '--json', 'number', '--jq', 'length'],
    repoRoot,
  );
  return /^\d+$/.test(out) ? Number(out) : null;
}

async function runOneScout({
  client,
  project,
  repoRoot,
  budget,
  configPath,
  baseDir,
  scoutAgent = 'opencode',
  scoutModel = DEFAULT_SUPERVISOR_OPTIONS.opencodeModel,
  engineeringAgent = '',
  engineeringSlots = engineeringAgent ? 1 : 0,
  direnvDir = '',
  scoutTimeoutMs = DEFAULT_SUPERVISOR_OPTIONS.scoutTimeoutMs,
  log,
}) {
  const clientScriptPath = path.join(REPO_ROOT, 'scripts', 'lan-client.mjs');
  let missionText = '';
  try {
    const model =
      typeof client.getModel === 'function'
        ? await client.getModel(project)
        : await client.getProjectModel(project);
    missionText = JSON.stringify(
      {
        project: model?.projectId ?? model?.project ?? project,
        intent: model?.intent ?? null,
        outcomes: model?.outcomes ?? model?.intent?.outcomes ?? [],
        constraints: model?.constraints ?? [],
        boundedContexts: model?.boundedContexts ?? [],
      },
      null,
      2,
    ).slice(0, 8000);
  } catch (err) {
    log(`scout[${project}]: model fetch warning: ${err?.message || err}`);
  }

  let allTasks = [];
  try {
    const res = await client.listTasks(project);
    allTasks = Array.isArray(res?.tasks) ? res.tasks : Array.isArray(res) ? res : [];
  } catch {
    allTasks = [];
  }
  const openTasks = allTasks.filter(
    (t) => t.status === 'open' || t.status === 'pending' || t.status === 'claimed',
  );
  const deferredTasks = allTasks.filter((t) => t.status === 'deferred' || t.status === 'hold');
  if (repoRoot) safeExec('git', ['-C', repoRoot, 'fetch', '-q', 'origin', 'main'], repoRoot);
  const recentCommits = repoRoot
    ? safeExec('git', ['-C', repoRoot, 'log', '-n', '40', '--oneline', 'origin/main'], repoRoot)
    : '';
  const openPrs = repoRoot
    ? safeExec('gh', ['pr', 'list', '--limit', '60', '--json', 'number,title'], repoRoot)
    : '';
  const rejectedPrs = repoRoot
    ? safeExec(
        'gh',
        [
          'pr',
          'list',
          '--state',
          'closed',
          '--search',
          'is:unmerged sort:updated-desc',
          '--limit',
          '40',
          '--json',
          'number,title',
        ],
        repoRoot,
      )
    : '';

  const mergedPrs = repoRoot
    ? safeExec(
        'gh',
        ['pr', 'list', '--state', 'merged', '--limit', '40', '--json', 'number,title'],
        repoRoot,
      )
    : '';

  const prompt = buildScoutPrompt({
    project,
    missionText,
    openTasks,
    deferredTasks,
    recentCommits,
    openPrs,
    rejectedPrs,
    mergedPrs,
    budget,
    configPath,
    clientScriptPath,
    planScriptPath: path.join(REPO_ROOT, 'scripts', 'lan-plan-task.mjs'),
    repoRoot,
    scoutAgent,
    engineeringAgent,
    engineeringSlots,
  });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const scoutCwd = path.join(baseDir, 'scout-cwd');
  mkdirSync(scoutCwd, { recursive: true });
  const promptPath = path.join(baseDir, 'prompts', `scout-${project}-${ts}.md`);
  mkdirSync(path.dirname(promptPath), { recursive: true });
  writeFileSync(promptPath, prompt, 'utf8');
  const logPath = path.join(baseDir, 'logs', `scout-${project}-${ts}.log`);

  log(
    `scout[${project}]: starting (budget=${budget}, agent=${scoutAgent}, model=${scoutModel || 'default'}, log=${logPath})`,
  );

  return new Promise((resolve) => {
    const child = spawnCliAgent({
      agentKind: scoutAgent,
      model: scoutModel,
      prompt,
      cwd: scoutCwd,
      logPath,
      direnvDir,
    });
    const timer = setTimeout(() => {
      log(`scout[${project}]: timeout after ${scoutTimeoutMs}ms, terminating pid=${child.pid}`);
      child.kill('SIGTERM');
    }, scoutTimeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      log(`scout[${project}]: exited code=${code} log=${logPath}`);
      resolve({ project, exitCode: code, logPath });
    });
  });
}

async function runSupervisor(parsed) {
  const { values, repos, booleans } = parsed;
  const kernel = await loadKernel();
  const { client, configPath, nodeConfig } = createClient(kernel, values.config);
  const machine = values.machine || nodeConfig.nodeId || 'local';
  const projects = splitCsv(values.projects);
  if (projects.length === 0) {
    throw new Error('Missing required --projects <p1,p2,...>');
  }
  const scoutEnabled =
    !booleans.has('no-scout') && (booleans.has('scout') || values['scout-projects'] !== undefined);
  const scoutProjects =
    splitCsv(values['scout-projects']).length > 0 ? splitCsv(values['scout-projects']) : projects;

  const agentKind = values.agent || DEFAULT_SUPERVISOR_OPTIONS.agent;
  const model = values.model ?? defaultModelForAgent(agentKind);

  const engineeringAgent = values['engineering-agent'] || '';
  const engineeringModel =
    values['engineering-model'] ?? (engineeringAgent ? defaultModelForAgent(engineeringAgent) : '');
  const engineeringWorkers = parseIntFlag(
    values['engineering-workers'],
    'engineering-workers',
    engineeringAgent ? 1 : DEFAULT_SUPERVISOR_OPTIONS.engineeringWorkers,
  );

  const scoutAgent = values['scout-agent'] || engineeringAgent || agentKind;
  const scoutModel = values['scout-model'] ?? defaultModelForAgent(scoutAgent);

  const direnvDir = values['direnv-dir'] ? expandHome(values['direnv-dir']) : '';
  const baseDir = path.resolve(
    expandHome(values['base-dir'] || path.join(homedir(), '.intentmeans', 'team-supervisor')),
  );
  const minWorkers = parseIntFlag(
    values['min-workers'],
    'min-workers',
    DEFAULT_SUPERVISOR_OPTIONS.minWorkers,
  );
  const maxWorkers = parseIntFlag(
    values['max-workers'],
    'max-workers',
    DEFAULT_SUPERVISOR_OPTIONS.maxWorkers,
  );
  let currentTarget = parseIntFlag(values['initial-workers'], 'initial-workers', minWorkers);

  const explicitCaps = normalizeCapList(splitCsv(values.cap));
  const allowSmallPool =
    maxWorkers > 0 && (explicitCaps.length === 0 || explicitCaps.includes('tier:small'));
  const allowEngineeringPool =
    Boolean(engineeringAgent) &&
    engineeringWorkers > 0 &&
    (explicitCaps.length === 0 || explicitCaps.includes('tier:engineering'));

  const capabilities = normalizeCapList([
    ...explicitCaps,
    ...(allowSmallPool ? ['tier:small'] : []),
    ...(allowEngineeringPool ? ['tier:engineering'] : []),
  ]);
  const configuredAgents = [agentKind, engineeringAgent, scoutAgent].filter(Boolean);

  const lowWaterMark = parseIntFlag(
    values['low-water-mark'],
    'low-water-mark',
    DEFAULT_SUPERVISOR_OPTIONS.lowWaterMark,
  );
  const maxOpenTasks = parseIntFlag(
    values['max-open-tasks'],
    'max-open-tasks',
    DEFAULT_SUPERVISOR_OPTIONS.maxOpenTasks,
  );
  const maxOpenPrs = parseIntFlag(
    values['max-open-prs'],
    'max-open-prs',
    DEFAULT_SUPERVISOR_OPTIONS.maxOpenPrs,
  );
  const scoutCooldownMs = parseIntFlag(
    values['scout-cooldown-ms'],
    'scout-cooldown-ms',
    DEFAULT_SUPERVISOR_OPTIONS.scoutCooldownMs,
  );
  const pollMs = parseIntFlag(values['poll-ms'], 'poll-ms', DEFAULT_SUPERVISOR_OPTIONS.pollMs);
  const heartbeatMs = parseIntFlag(
    values['heartbeat-ms'],
    'heartbeat-ms',
    DEFAULT_SUPERVISOR_OPTIONS.heartbeatMs,
  );
  const leaseMs = parseIntFlag(values['lease-ms'], 'lease-ms', DEFAULT_SUPERVISOR_OPTIONS.leaseMs);
  const agentTimeoutMs = parseIntFlag(
    values['agent-timeout-ms'],
    'agent-timeout-ms',
    DEFAULT_SUPERVISOR_OPTIONS.agentTimeoutMs,
  );
  const scoutTimeoutMs = parseIntFlag(
    values['scout-timeout-ms'],
    'scout-timeout-ms',
    DEFAULT_SUPERVISOR_OPTIONS.scoutTimeoutMs,
  );
  const messagePollMs = parseIntFlag(
    values['message-poll-ms'],
    'message-poll-ms',
    DEFAULT_SUPERVISOR_OPTIONS.messagePollMs,
  );
  const maxWakes = parseIntFlag(
    values['max-wakes'],
    'max-wakes',
    DEFAULT_SUPERVISOR_OPTIONS.maxWakes,
  );
  const maxLoadPerCpu = parseFloatFlag(
    values['max-load-per-cpu'],
    'max-load-per-cpu',
    DEFAULT_SUPERVISOR_OPTIONS.maxLoadPerCpu,
  );
  const scaleUpCooldownMs = parseIntFlag(
    values['scale-up-cooldown-ms'],
    'scale-up-cooldown-ms',
    DEFAULT_SUPERVISOR_OPTIONS.scaleUpCooldownMs,
  );

  mkdirSync(path.join(baseDir, 'logs'), { recursive: true });
  mkdirSync(path.join(baseDir, 'worktrees'), { recursive: true });
  mkdirSync(path.join(baseDir, 'prompts'), { recursive: true });

  const supervisorLogPath = path.join(baseDir, 'logs', 'supervisor.log');
  const statusPath = path.join(baseDir, 'supervisor-status.json');
  const clientScriptPath = path.join(REPO_ROOT, 'scripts', 'lan-client.mjs');
  const coordScriptPath = path.join(REPO_ROOT, 'scripts', 'lan-coord.mjs');
  const dmScriptPath = path.join(REPO_ROOT, 'scripts', 'lan-dm.mjs');
  const dmConfig = {
    configPath,
    configDir: path.dirname(configPath),
    nodeId: nodeConfig.nodeId ?? null,
  };
  const agentRecords = new TeamAgentRecords(path.join(baseDir, 'agents.json'));
  const fetchUnread = ({ project, agentId }, after) =>
    fetchUnreadMessages((urlPath, init) => client.request(urlPath, init), dmConfig, {
      project,
      agentId,
      after,
    });
  const messageWatch = new MessageWatch(fetchUnread);
  let lastMessagePollAtMs = 0;

  const log = (msg) => {
    const line = `[${new Date().toISOString()}] [${machine}] ${msg}`;
    try {
      const fd = openSync(supervisorLogPath, 'a');
      writeFileSync(fd, `${line}\n`, 'utf8');
      closeSync(fd);
    } catch {
      // ignore
    }
    console.log(line);
  };

  const activeWorkers = new Map();
  let workerSeq = 0;
  let activeScout = null;
  const lastScoutByProject = new Map();
  let lastScaleUpAtMs = 0;
  let lastScaleReason = 'initial';
  const recentOutcomes = []; // { atMs, ok, conflict }
  const launchBackoff = { small: new LaunchBackoff(), engineering: new LaunchBackoff() };
  let stopping = false;

  const countActiveByTier = (tier) => {
    let n = 0;
    for (const w of activeWorkers.values()) {
      if (w.tier === tier) n += 1;
    }
    return n;
  };

  const pruneOutcomes = (nowMs) => {
    const cutoff = nowMs - 30 * 60_000;
    while (recentOutcomes.length > 0 && recentOutcomes[0].atMs < cutoff) {
      recentOutcomes.shift();
    }
  };

  const saveStatus = () => {
    const cpuCount = cpus().length || 1;
    const load1m = loadavg()[0] || 0;
    const activeSmallCount = countActiveByTier('small');
    const activeEngineeringCount = countActiveByTier('engineering');
    const activeAgentCount = activeWorkers.size + (activeScout ? 1 : 0);
    writeStatusAtomic(statusPath, {
      pid: process.pid,
      machine,
      nodeId: nodeConfig.nodeId,
      agentKind,
      model,
      engineeringAgent: engineeringAgent || null,
      engineeringModel: engineeringModel || null,
      engineeringWorkers,
      scoutAgent,
      scoutModel: scoutModel || null,
      capabilities,
      projects,
      scoutEnabled,
      scoutProjects,
      minWorkers,
      maxWorkers,
      currentTarget,
      lastScaleReason,
      cpuCount,
      load1m,
      activeWorkerCount: activeWorkers.size,
      activeSmallCount,
      activeEngineeringCount,
      activeAgentCount,
      activeWorkers: [...activeWorkers.values()].map((w) => ({
        workerId: w.workerId,
        tier: w.tier,
        agentKind: w.agentKind,
        model: w.model,
        pid: w.pid,
        project: w.project,
        taskId: w.taskId,
        title: w.title,
        worktreePath: w.worktreePath,
        branchName: w.branchName,
        logPath: w.logPath,
        startedAt: w.startedAt,
      })),
      activeScout,
      updatedAt: new Date().toISOString(),
    });
  };

  const sendHeartbeat = async () => {
    try {
      const activeAgentCount = activeWorkers.size + (activeScout ? 1 : 0);
      const { agents, options } = buildHeartbeatPayload({
        kernel,
        configuredAgents,
        activeAgentCount,
        capabilities,
      });
      await client.heartbeat(agents, options);
    } catch (err) {
      log(`heartbeat warning: ${err?.message || err}`);
    }
  };

  const agentEnv = (project, taskId, agentId, sessionId) => ({
    INTENTMEANS_CONFIG: configPath,
    INTENTMEANS_PROJECT: project,
    INTENTMEANS_TASK: taskId,
    ...(agentId ? { INTENTMEANS_AGENT_ID: agentId } : {}),
    ...(sessionId ? { INTENTMEANS_SESSION_ID: sessionId } : {}),
  });

  const removeCleanWorktree = (repoRoot, worktreePath, workerId) => {
    const dirty = safeExec('git', ['-C', worktreePath, 'status', '--porcelain'], worktreePath);
    if (dirty === '') {
      safeExec('git', ['-C', repoRoot, 'worktree', 'remove', worktreePath], repoRoot);
    } else {
      log(`worker ${workerId} left dirty worktree at ${worktreePath} for inspection`);
    }
  };

  const noteQuickFailure = (tier, startedAtMs, what) => {
    const pauseMs = launchBackoff[tier].failed({ startedAtMs, nowMs: Date.now() });
    if (pauseMs > 0) {
      log(`${what}; pausing ${tier} claims for ${Math.round(pauseMs / 1000)}s`);
    }
  };

  const launchWorker = async (project, task, { tier, workerAgentKind, workerModel }) => {
    const launchedAtMs = Date.now();
    const repoRoot = repos[project];
    if (!repoRoot || !existsSync(repoRoot)) {
      log(`worker skip: no local repo configured for ${project}, releasing ${task.id}`);
      await client
        .releaseTask(project, task.id, {
          reason: `No local repo configured on ${machine}`,
          notTried: true,
        })
        .catch(() => {});
      return;
    }

    workerSeq += 1;
    const tierTag = tier === 'engineering' ? 'eng' : 'w';
    const workerId = `${machine}-${tierTag}${workerSeq}`;
    const shortId = String(task.id)
      .replace(/^task_/, '')
      .slice(0, 8);
    // Worker numbers start over with the supervisor. The start time keeps a retry
    // from colliding with a branch that an earlier worker left.
    const runTag = launchedAtMs.toString(36);
    const worktreePath = path.join(
      baseDir,
      'worktrees',
      `${project}-${shortId}-${workerId}-${runTag}`,
    );
    const branchName = `auto/${workerId}-${project}-${shortId}-${runTag}`;

    safeExec('git', ['-C', repoRoot, 'fetch', '-q', 'origin', 'main'], repoRoot);
    try {
      execFileSync(
        GIT_BIN,
        ['-C', repoRoot, 'worktree', 'add', '-q', '-b', branchName, worktreePath, 'origin/main'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
        },
      );
    } catch (err) {
      log(`worktree add failed for ${project}/${task.id}: ${err?.message || err}`);
      await client
        .releaseTask(project, task.id, {
          reason: `Worktree creation failed on ${machine}`,
          notTried: true,
        })
        .catch(() => {});
      noteQuickFailure(tier, launchedAtMs, `worktree creation failed for ${project}`);
      return;
    }

    let taskContextJson = '';
    try {
      const ctx = await client.getTaskContext(project, task.id, { full: true });
      taskContextJson = JSON.stringify(ctx, null, 2);
    } catch {
      taskContextJson = '';
    }

    const sessionId = newTeamSessionId(workerAgentKind);
    let agentId = null;
    let unread = { messages: [] };
    try {
      agentId = await registerTeamAgent(client, dmConfig, {
        project,
        taskId: task.id,
        title: task.title,
        agentKind: workerAgentKind,
        machine,
        sessionId,
      });
      unread = await fetchUnread({ project, agentId }, 0);
    } catch (err) {
      log(`messaging problem for worker ${workerId}: ${err?.message || err}`);
    }

    let priorWork = '';
    try {
      priorWork = formatPriorWork(
        findPriorWork({ repoRoot, title: task.title, description: task.description }),
      ).slice(0, 4000);
    } catch (err) {
      log(`earlier-work check failed for ${project}/${task.id}: ${err?.message || err}`);
    }

    const prompt = buildWorkerPrompt({
      project,
      task,
      taskContextJson,
      worktreePath,
      branchName,
      machine,
      workerId,
      agentKind: workerAgentKind,
      tier,
      configPath,
      clientScriptPath,
      coordScriptPath,
      dmScriptPath,
      agentId,
      messages: unread.messages,
      restartable: sessionId !== null,
      priorWork,
    });
    const promptPath = path.join(baseDir, 'prompts', `${workerId}-${project}-${shortId}.md`);
    writeFileSync(promptPath, prompt, 'utf8');
    const logPath = path.join(baseDir, 'logs', `${workerId}-${project}-${shortId}.log`);

    const startedAtMs = Date.now();
    const child = spawnCliAgent({
      agentKind: workerAgentKind,
      model: workerModel,
      prompt,
      cwd: worktreePath,
      logPath,
      direnvDir,
      sessionId,
      extraEnv: agentEnv(project, task.id, agentId, sessionId),
    });

    if (unread.messages.length > 0) {
      markMessagesRead(dmConfig, { project, agentId, nextSince: unread.nextSince });
    }

    const renewTimer = setInterval(() => {
      client.renewTask(project, task.id, { leaseMs }).catch((err) => {
        log(`lease renew warning [${workerId}/${task.id}]: ${err?.message || err}`);
      });
    }, DEFAULT_SUPERVISOR_OPTIONS.leaseRenewMs);

    const timeoutTimer = setTimeout(() => {
      log(`worker ${workerId} timed out on ${project}/${task.id}; terminating pid=${child.pid}`);
      child.kill('SIGTERM');
    }, agentTimeoutMs);

    const entry = {
      workerId,
      tier,
      agentKind: workerAgentKind,
      model: workerModel || null,
      pid: child.pid,
      project,
      taskId: task.id,
      title: task.title,
      worktreePath,
      branchName,
      logPath,
      startedAt: new Date().toISOString(),
      agentId,
    };
    activeWorkers.set(workerId, entry);
    if (agentId && sessionId) {
      agentRecords.put({
        agentId,
        sessionId,
        project,
        taskId: task.id,
        title: task.title,
        tier,
        agentKind: workerAgentKind,
        model: workerModel || '',
        worktreePath,
        branchName,
        pid: child.pid,
        lastRunAtMs: Date.now(),
        finished: false,
        wakes: 0,
        wokenForSeq: 0,
      });
    }
    saveStatus();
    log(
      `started ${workerId} (tier=${tier}, agent=${workerAgentKind}) pid=${child.pid} ${project}/${task.id} branch=${branchName} log=${logPath}`,
    );

    child.once('close', async (code) => {
      clearInterval(renewTimer);
      clearTimeout(timeoutTimer);
      activeWorkers.delete(workerId);
      const nowMs = Date.now();
      const quickExit = isQuickExit({ exitCode: code, startedAtMs, nowMs });
      let ok = false;
      let conflict = false;
      // Before the task goes back, or the next tick could claim it once more.
      if (quickExit) {
        noteQuickFailure(
          tier,
          startedAtMs,
          `worker ${workerId} died at once (exit=${code}), see ${logPath}`,
        );
      }

      try {
        const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
        conflict = /CONFLICT \(|merge conflict|could not apply/i.test(logText);
        let taskStatus = 'claimed';
        try {
          const latest = await client.getTaskContext(project, task.id, { full: true });
          const rec = latest?.task && typeof latest.task === 'object' ? latest.task : latest;
          taskStatus = rec?.status || 'claimed';
        } catch {
          // ignore
        }

        if (taskStatus === 'completed') {
          ok = true;
        } else if (taskStatus === 'claimed') {
          let prUrl = parsePrUrlFromOutput(logText);
          if (!prUrl) {
            const ghPr = safeExec(
              'gh',
              ['pr', 'list', '--head', branchName, '--json', 'url', '--jq', '.[0].url'],
              worktreePath,
            );
            if (ghPr?.startsWith('https://github.com/')) prUrl = ghPr;
          }
          if (prUrl) {
            if (typeof client.linkTask === 'function') {
              await client
                .linkTask(project, task.id, { prUrls: [prUrl], merge: true })
                .catch(() => {});
            } else if (typeof client.putTaskLinks === 'function') {
              await client
                .putTaskLinks(project, task.id, { prUrls: [prUrl], merge: true })
                .catch(() => {});
            }
            await client
              .completeTask(project, task.id, {
                summary: `Autonomous worker ${workerId} (${workerAgentKind}/${tier}) opened PR ${prUrl} (exit=${code}).`,
              })
              .catch(() => {});
            ok = true;
            log(`worker ${workerId} finalized ${project}/${task.id} with PR ${prUrl}`);
          } else {
            await client
              .releaseTask(project, task.id, {
                reason: `Autonomous worker ${workerId} (${workerAgentKind}/${tier}) exited (code=${code}) without opening a PR${quickExit ? ` after ${Math.round((nowMs - startedAtMs) / 1000)}s` : ''}.`,
                notTried: quickExit,
              })
              .catch(() => {});
            log(`worker ${workerId} released ${project}/${task.id} (exit=${code}, no PR)`);
          }
        }
      } finally {
        if (ok || !quickExit) launchBackoff[tier].worked();
        removeCleanWorktree(repoRoot, worktreePath, workerId);
        agentRecords.update(agentId, { finished: true });
        recentOutcomes.push({ atMs: nowMs, ok, conflict });
        pruneOutcomes(nowMs);
        saveStatus();
      }
    });
  };

  /** Put the finished worker's branch back at its old path; its session belongs to that path. */
  const restoreWorktree = ({ project, worktreePath, branchName }) => {
    const repoRoot = repos[project];
    if (!existsSync(worktreePath)) {
      execFileSync(GIT_BIN, ['-C', repoRoot, 'worktree', 'add', '-q', worktreePath, branchName], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      });
    }
    // Others may have pushed to the PR branch. Stays as it is when it cannot fast-forward.
    safeExec('git', ['-C', worktreePath, 'fetch', '-q', 'origin', branchName], worktreePath);
    safeExec('git', ['-C', worktreePath, 'merge', '-q', '--ff-only', 'FETCH_HEAD'], worktreePath);
  };

  const wakeAgent = ({ record, messages, nextSince }) => {
    const { agentId, sessionId, project, taskId, agentKind: kind, worktreePath } = record;
    // Counted before the restart, so a failing restart cannot repeat forever.
    agentRecords.update(agentId, { wokenForSeq: nextSince, wakes: record.wakes + 1 });
    restoreWorktree(record);
    workerSeq += 1;
    const workerId = `${machine}-msg${workerSeq}`;
    const logPath = path.join(baseDir, 'logs', `${workerId}-${agentId}.log`);
    const child = spawnCliAgent({
      agentKind: kind,
      model: record.model,
      prompt: buildWakePrompt({ ...record, messages, dmScriptPath, configPath }),
      cwd: worktreePath,
      logPath,
      direnvDir,
      sessionId,
      resume: true,
      extraEnv: agentEnv(project, taskId, agentId, sessionId),
    });
    markMessagesRead(dmConfig, { project, agentId, nextSince });
    const timeoutTimer = setTimeout(() => {
      log(`worker ${workerId} timed out answering messages; terminating pid=${child.pid}`);
      child.kill('SIGTERM');
    }, agentTimeoutMs);
    activeWorkers.set(workerId, {
      ...record,
      workerId,
      pid: child.pid,
      logPath,
      startedAt: new Date().toISOString(),
    });
    agentRecords.update(agentId, { pid: child.pid, lastRunAtMs: Date.now(), finished: false });
    log(
      `restarted ${agentId} as ${workerId} pid=${child.pid} for ${messages.length} message(s) log=${logPath}`,
    );
    child.once('close', (code) => {
      clearTimeout(timeoutTimer);
      activeWorkers.delete(workerId);
      removeCleanWorktree(repos[project], worktreePath, workerId);
      agentRecords.update(agentId, { finished: true });
      log(
        `worker ${workerId} finished answering messages (exit=${code}, restart ${record.wakes} of ${maxWakes})`,
      );
      saveStatus();
    });
  };

  /** Restart finished agents that have unread messages, within the same worker limits as tasks. */
  const wakeAgentsWithMessages = async () => {
    const nowMs = Date.now();
    if (nowMs - lastMessagePollAtMs < messagePollMs) return;
    lastMessagePollAtMs = nowMs;
    const limits = {
      small: allowSmallPool ? currentTarget : 0,
      engineering: allowEngineeringPool ? engineeringWorkers : 0,
    };
    const hasSlot = ({ tier }) => countActiveByTier(tier) < limits[tier];
    const candidates = agentRecords
      .reachable(nowMs)
      .filter(
        (record) =>
          repos[record.project] &&
          record.wakes < maxWakes &&
          hasSlot(record) &&
          ![...activeWorkers.values()].some((w) => w.agentId === record.agentId) &&
          !mayStillRun(record, nowMs, 2 * agentTimeoutMs),
      );
    try {
      for await (const found of messageWatch.unread(candidates)) {
        if (stopping) return;
        // Without a free slot the message stays unread for a later pass.
        if (!hasSlot(found.record)) continue;
        try {
          wakeAgent(found);
        } catch (err) {
          log(`could not restart ${found.record.agentId}: ${err?.message || err}`);
        }
      }
    } catch (err) {
      log(`message check failed: ${err?.message || err}`);
    }
  };

  const claimAndLaunchTier = async ({
    tasksByProject,
    tier,
    targetCount,
    workerAgentKind,
    workerModel,
  }) => {
    const cap = tier === 'engineering' ? 'tier:engineering' : 'tier:small';
    const mayRun = () => launchBackoff[tier].limit(targetCount, Date.now());
    while (countActiveByTier(tier) < mayRun() && !stopping) {
      let claimedAny = false;
      for (const project of projects) {
        if (countActiveByTier(tier) >= mayRun()) break;
        if (!repos[project]) continue;
        const projectTasks = tasksByProject.get(project) || [];
        const candidate = selectNextTaskForTier(projectTasks, tier, workerAgentKind);
        if (!candidate) continue;
        try {
          const claimedTask = await client.claimTask(project, candidate.id, {
            agentId: workerAgentKind,
            capabilities: [cap],
            leaseMs,
            // Refused when the task changed since it was listed, for example by a new failure note.
            expectedVersion: candidate.version,
          });
          candidate.status = 'claimed';
          candidate.assignedNodeId = nodeConfig.nodeId;
          claimedAny = true;
          await launchWorker(project, claimedTask?.task || claimedTask || candidate, {
            tier,
            workerAgentKind,
            workerModel,
          });
        } catch (err) {
          candidate.status = 'claimed';
          log(`claimTask[${project}/${candidate.id}] (${tier}) skipped: ${err?.message || err}`);
        }
      }
      if (!claimedAny) break;
    }
  };

  const tick = async () => {
    if (stopping) return;
    const nowMs = Date.now();
    pruneOutcomes(nowMs);

    const tasksByProject = new Map();
    let totalSmallClaimable = 0;
    let totalEngineeringClaimable = 0;

    for (const project of projects) {
      let tasks = [];
      try {
        const res = await client.listTasks(project);
        tasks = Array.isArray(res?.tasks) ? res.tasks : Array.isArray(res) ? res : [];
      } catch (err) {
        log(`listTasks[${project}] warning: ${err?.message || err}`);
        continue;
      }
      tasksByProject.set(project, tasks);
      totalSmallClaimable += countClaimableTasks(tasks, 'small');
      totalEngineeringClaimable += countClaimableTasks(tasks, 'engineering');

      if (scoutEnabled && !activeScout && scoutProjects.includes(project)) {
        const scoutInputs = {
          tasks,
          lowWaterMark,
          maxOpenTasks,
          lastScoutAtMs: lastScoutByProject.get(project) || 0,
          nowMs,
          scoutCooldownMs,
          maxOpenPrs,
        };
        let decision = shouldScoutReplenish(scoutInputs);
        // Ask GitHub only when a scout would otherwise start.
        if (decision.shouldRun) {
          decision = shouldScoutReplenish({
            ...scoutInputs,
            openPrCount: countOpenPrs(repos[project], maxOpenPrs),
          });
          if (decision.reason === 'pr_backlog') {
            lastScoutByProject.set(project, nowMs);
            log(`scout[${project}]: waiting, ${maxOpenPrs} or more PRs are open`);
          }
        }
        if (decision.shouldRun) {
          lastScoutByProject.set(project, nowMs);
          activeScout = {
            project,
            agentKind: scoutAgent,
            model: scoutModel || null,
            startedAt: new Date().toISOString(),
            budget: decision.budget,
          };
          saveStatus();
          runOneScout({
            client,
            project,
            repoRoot: repos[project] || '',
            budget: decision.budget,
            configPath,
            baseDir,
            scoutAgent,
            scoutModel,
            engineeringAgent,
            engineeringSlots: allowEngineeringPool ? engineeringWorkers : 0,
            direnvDir,
            scoutTimeoutMs,
            log,
          })
            .catch((err) => log(`scout[${project}] error: ${err?.message || err}`))
            .finally(() => {
              activeScout = null;
              saveStatus();
            });
        }
      }
    }

    const activeSmallCount = countActiveByTier('small');
    const recentSuccesses = recentOutcomes.filter((o) => o.ok).length;
    const recentFailures = recentOutcomes.filter((o) => !o.ok).length;
    const recentConflicts = recentOutcomes.filter((o) => o.conflict).length;
    const decision = computeAdaptiveTargetConcurrency({
      currentTarget,
      activeWorkers: activeSmallCount,
      claimableTasks: totalSmallClaimable,
      minWorkers,
      maxWorkers,
      load1m: loadavg()[0] || 0,
      cpuCount: cpus().length || 1,
      maxLoadPerCpu,
      recentSuccesses,
      recentFailures,
      recentConflicts,
      lastScaleUpAtMs,
      nowMs,
      scaleUpCooldownMs,
    });
    if (decision.nextTarget !== currentTarget) {
      log(
        `adaptive concurrency (small): ${currentTarget} -> ${decision.nextTarget} (${decision.action}: ${decision.reason}, smallClaimable=${totalSmallClaimable}, engClaimable=${totalEngineeringClaimable}, activeSmall=${activeSmallCount})`,
      );
      currentTarget = decision.nextTarget;
      if (decision.action === 'scale_up') {
        lastScaleUpAtMs = nowMs;
      }
    }
    lastScaleReason = decision.reason;

    await wakeAgentsWithMessages();

    if (allowEngineeringPool) {
      await claimAndLaunchTier({
        tasksByProject,
        tier: 'engineering',
        targetCount: engineeringWorkers,
        workerAgentKind: engineeringAgent,
        workerModel: engineeringModel,
      });
    }

    if (allowSmallPool) {
      await claimAndLaunchTier({
        tasksByProject,
        tier: 'small',
        targetCount: currentTarget,
        workerAgentKind: agentKind,
        workerModel: model,
      });
    }

    saveStatus();
  };

  log(
    `supervisor starting pid=${process.pid} machine=${machine} small=${agentKind}(${model || 'default'}) engineering=${engineeringAgent || 'none'}(${engineeringModel || 'default'}, slots=${engineeringWorkers}) scout=${scoutEnabled ? `${scoutAgent}(${scoutModel || 'default'})` : 'off'} caps=[${capabilities.join(',')}] projects=[${projects.join(',')}] smallWorkers=${currentTarget} (min=${minWorkers}, max=${maxWorkers})`,
  );
  await sendHeartbeat();
  const hbInterval = setInterval(() => {
    void sendHeartbeat();
  }, heartbeatMs);

  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    clearInterval(hbInterval);
    log(`received ${sig}; stopping supervisor loop (activeWorkers=${activeWorkers.size})`);
    saveStatus();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await tick();
  setInterval(() => {
    void tick();
  }, pollMs);
}

async function main(argv) {
  const parsed = parseTeamArgs(argv);
  if (parsed.booleans.has('help') || !parsed.command) {
    console.log(
      [
        'Usage: node scripts/lan-team.mjs <supervise|scout|status> [options]',
        '',
        'Supervise options:',
        '  --config <path>              Path to LAN node config JSON',
        '  --machine <name>             Machine label (e.g. m1, m4)',
        '  --projects <p1,p2,...>       Comma-separated IntentMeans project IDs',
        '  --repo <project>=<path>      Repeatable local repo mapping',
        '  --agent <opencode|claude|codex|cursor>  Small-task worker agent (default: opencode)',
        '  --model <model>              Small-task worker model',
        '  --engineering-agent <agent>  Non-Go lead agent for tier:engineering tasks',
        '  --engineering-model <model>  Model for tier:engineering lead agent',
        '  --engineering-workers <n>    Concurrent engineering lead slots (default: 1 when --engineering-agent set)',
        '  --scout / --no-scout         Enable/disable manager/scout replenishment',
        '  --scout-projects <p1,p2>     Projects this node scouts (default: --projects)',
        '  --scout-agent <agent>        Manager/scout agent (default: --engineering-agent or --agent)',
        '  --scout-model <model>        Manager/scout model',
        '  --max-open-prs <n>           Stop scouting while this many PRs are open (default: 10)',
        '  --cap <c1,c2>                Explicit capability filter (e.g. tier:small,tier:engineering)',
        '  --direnv-dir <path>          Optional direnv directory for opencode',
        '  --base-dir <path>            Worktrees, prompts, logs, and status directory',
        '  --min-workers <n>            Minimum small-task concurrency (default: 1)',
        '  --initial-workers <n>        Initial small-task concurrency',
        '  --max-workers <n>            Maximum small-task concurrency (default: 3)',
        '  --message-poll-ms <ms>       How often to look for messages to finished agents (default: 10000)',
        '  --max-wakes <n>              Restarts per finished agent; 0 turns restarts off (default: 5)',
      ].join('\n'),
    );
    return;
  }
  if (parsed.command === 'status') {
    const baseDir = path.resolve(
      expandHome(
        parsed.values['base-dir'] || path.join(homedir(), '.intentmeans', 'team-supervisor'),
      ),
    );
    const statusPath = path.join(baseDir, 'supervisor-status.json');
    if (!existsSync(statusPath)) {
      console.log(JSON.stringify({ running: false, statusPath }, null, 2));
      return;
    }
    console.log(readFileSync(statusPath, 'utf8'));
    return;
  }
  if (parsed.command === 'scout') {
    const kernel = await loadKernel();
    const { client, configPath } = createClient(kernel, parsed.values.config);
    const project = parsed.values.project;
    if (!project) throw new Error('Missing --project <p>');
    const baseDir = path.resolve(
      expandHome(
        parsed.values['base-dir'] || path.join(homedir(), '.intentmeans', 'team-supervisor'),
      ),
    );
    const budget = parseIntFlag(parsed.values.budget, 'budget', 3);
    const engineeringAgent = parsed.values['engineering-agent'] || '';
    const scoutAgent =
      parsed.values['scout-agent'] ||
      engineeringAgent ||
      parsed.values.agent ||
      DEFAULT_SUPERVISOR_OPTIONS.agent;
    const scoutModel =
      parsed.values['scout-model'] ?? parsed.values.model ?? defaultModelForAgent(scoutAgent);
    const direnvDir = parsed.values['direnv-dir'] ? expandHome(parsed.values['direnv-dir']) : '';
    const res = await runOneScout({
      client,
      project,
      repoRoot: parsed.repos[project] || parsed.values['repo-root'] || '',
      budget,
      configPath,
      baseDir,
      scoutAgent,
      scoutModel,
      engineeringAgent,
      direnvDir,
      scoutTimeoutMs: DEFAULT_SUPERVISOR_OPTIONS.scoutTimeoutMs,
      log: (m) => console.log(m),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (parsed.command === 'supervise') {
    await runSupervisor(parsed);
    return;
  }
  throw new Error(`Unknown command: ${parsed.command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
