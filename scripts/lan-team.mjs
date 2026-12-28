#!/usr/bin/env node
/**
 * IntentMeans persistent self-replenishing Scout + Adaptive Concurrency Supervisor.
 *
 * Subcommands:
 *   supervise  Continuously heartbeats the node, runs intent-to-task scouts when
 *              claimable work drops below a low-water mark, and manages an adaptive
 *              pool of autonomous CLI builder workers in isolated git worktrees.
 *   scout      Run a single scout replenishment pass for one project.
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_SUPERVISOR_OPTIONS = Object.freeze({
  agent: 'opencode',
  opencodeModel: 'opencode-go/iceman-contributor-free',
  claudeModel: 'claude-opus-5-6',
  minWorkers: 1,
  maxWorkers: 3,
  lowWaterMark: 4,
  maxOpenTasks: 8,
  scoutCooldownMs: 300_000,
  pollMs: 15_000,
  heartbeatMs: 30_000,
  leaseMs: 3_600_000,
  leaseRenewMs: 600_000,
  agentTimeoutMs: 3_600_000,
  scoutTimeoutMs: 600_000,
  maxLoadPerCpu: 0.85,
  scaleUpCooldownMs: 90_000,
});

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
 * Count tasks that are genuinely open and eligible for autonomous claiming
 * (excludes deferred, hold, claimed, completed, failed, cancelled, assigned,
 * and ready === false tasks).
 */
export function countClaimableTasks(tasks) {
  if (!Array.isArray(tasks)) return 0;
  let count = 0;
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    if (task.status !== 'open' && task.status !== 'pending') continue;
    if (task.assignedNodeId !== null && task.assignedNodeId !== undefined) continue;
    if (task.ready === false) continue;
    count += 1;
  }
  return count;
}

/**
 * Determine whether the intent-to-task scout should run for a project and how
 * many tasks it may create (capped to avoid flooding the queue).
 */
export function shouldScoutReplenish({
  tasks,
  lowWaterMark = DEFAULT_SUPERVISOR_OPTIONS.lowWaterMark,
  maxOpenTasks = DEFAULT_SUPERVISOR_OPTIONS.maxOpenTasks,
  lastScoutAtMs = 0,
  nowMs = Date.now(),
  scoutCooldownMs = DEFAULT_SUPERVISOR_OPTIONS.scoutCooldownMs,
}) {
  const claimableCount = countClaimableTasks(tasks);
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

/**
 * Build the prompt for the read-only intent-to-task scout agent.
 */
export function buildScoutPrompt({
  project,
  missionText,
  openTasks = [],
  deferredTasks = [],
  recentCommits = '',
  openPrs = '',
  budget = 3,
  configPath,
  clientScriptPath,
  repoRoot = '',
}) {
  const openSummary =
    openTasks.length === 0
      ? '(none)'
      : openTasks
          .map(
            (t) => `- [${t.id}] (p=${t.priority ?? 0}, intent=${t.intentId ?? 'none'}) ${t.title}`,
          )
          .join('\n');
  const deferredSummary =
    deferredTasks.length === 0
      ? '(none)'
      : deferredTasks.map((t) => `- [${t.id}] (${t.status}) ${t.title}`).join('\n');

  return [
    `You are an autonomous Intent-to-Task Scout for project "${project}" in IntentMeans.`,
    'Your job is to inspect the project Intent hierarchy, recent git commits, open PRs, and existing tasks,',
    `then create up to ${budget} small, concrete, non-overlapping, measurable, intent-linked tasks for builder workers.`,
    '',
    '## Hard Rules',
    '- DO NOT edit, create, or delete any files in any git repository. You are read-only on code.',
    '- Every task MUST be linked to a real intent/outcome ID from the project model below using --intent <id>.',
    '- Never duplicate any existing open, claimed, or deferred task.',
    '- Never create hardware-gated tasks (e.g. Quest 3 headset tests) as open claimable tasks.',
    '- Each task should be completable in a single focused PR with clear acceptance criteria and test verification.',
    '- Prefer tasks that touch non-overlapping files/modules so parallel builder workers do not conflict.',
    '',
    '## How to Create Each Task',
    `Run: node ${clientScriptPath} --config ${configPath} task-create --project ${project} --intent <INTENT_ID> --priority <30-80> --title "<concise title>" --description "<clear goal, files/module hints, acceptance criteria, and test command>"`,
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
    `Create between 2 and ${budget} high-value, non-overlapping tasks now, then print a short summary of the task IDs you created.`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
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
  configPath,
  clientScriptPath,
  coordScriptPath,
}) {
  return [
    `You are autonomous builder worker ${workerId} (${agentKind} on ${machine}) executing an IntentMeans task.`,
    '',
    '## Assignment',
    `- Project: ${project}`,
    `- Task ID: ${task.id}`,
    `- Intent ID: ${task.intentId ?? 'none'}`,
    `- Title: ${task.title}`,
    `- Isolated Worktree: ${worktreePath}`,
    `- Git Branch: ${branchName}`,
    '',
    '## Task Description',
    task.description || '(no description provided)',
    '',
    taskContextJson ? `## IntentMeans Task Context\n${taskContextJson.slice(0, 6000)}` : '',
    '',
    '## Safety & Environment Rules (MANDATORY)',
    `1. Start EVERY shell command with: cd ${worktreePath} || exit 1`,
    '2. Set export MISE_TRUSTED_CONFIG_PATHS="$PWD" before running mise/node/pnpm.',
    '3. NEVER modify any primary working copy outside your assigned worktree.',
    '4. NEVER run mise trust, pnpm hooks:install, git clean, git reset --hard, or git commit --no-verify.',
    '5. Never print secrets or tokens.',
    '',
    '## Execution Steps',
    '1. Inspect the relevant code and tests inside your worktree.',
    '2. Implement the smallest, cleanest fix/feature that fully satisfies the task and its parent Intent.',
    '3. Add or update unit/integration tests and run targeted tests, typecheck, and lint until green.',
    '4. Commit your changes on your branch, push to origin, and open a GitHub PR with gh pr create.',
    `5. Record progress and link the PR in IntentMeans:`,
    `   node ${coordScriptPath} progress --config ${configPath} --project ${project} --task ${task.id} --stage pr_opened --machine ${machine} --agent ${agentKind} --summary "Opened PR <URL>"`,
    `   node ${clientScriptPath} --config ${configPath} task-link --project ${project} --task ${task.id} --prs "<PR_URL>"`,
    `   node ${clientScriptPath} --config ${configPath} task-complete --project ${project} --task ${task.id} --summary "Implemented and opened PR <PR_URL>; tests passed."`,
    '6. If you uncover concrete adjacent follow-up work, file it in IntentMeans with task-create linked to the same --intent.',
    '7. If you cannot complete the task cleanly, release it with a clear --reason using task-release.',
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
    serverUrl: raw.serverUrl,
    nodeId: raw.nodeId,
    token: raw.token,
    tlsCertPem: raw.tlsCertPem,
    tlsFingerprint: raw.tlsFingerprint,
  });
  return { client, configPath: resolved, nodeConfig: raw };
}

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

function spawnCliAgent({ agentKind, model, prompt, cwd, logPath, direnvDir }) {
  mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'a');
  const env = {
    ...process.env,
    PATH: `${homedir()}/.local/bin:${homedir()}/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
    MISE_TRUSTED_CONFIG_PATHS: cwd,
  };

  let bin;
  let args;
  if (agentKind === 'claude') {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    bin = path.join(homedir(), '.local', 'bin', 'claude');
    args = [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'bypassPermissions',
      '--settings',
      '{"autoMemoryEnabled": false}',
      '--model',
      model,
    ];
  } else {
    const opencodeBin = path.join(homedir(), '.opencode', 'bin', 'opencode');
    if (direnvDir) {
      bin = 'direnv';
      args = [
        'exec',
        direnvDir,
        opencodeBin,
        '--standalone',
        'run',
        '--auto',
        '--model',
        model,
        prompt,
      ];
    } else {
      bin = opencodeBin;
      args = ['--standalone', 'run', '--auto', '--model', model, prompt];
    }
  }

  const child = spawn(bin, args, {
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

async function runOneScout({
  client,
  project,
  repoRoot,
  budget,
  configPath,
  baseDir,
  scoutModel,
  direnvDir,
  scoutTimeoutMs,
  log,
}) {
  const clientScriptPath = path.join(REPO_ROOT, 'scripts', 'lan-client.mjs');
  let missionText = '';
  try {
    const model = await client.getProjectModel(project);
    missionText = JSON.stringify(
      {
        project: model?.project ?? project,
        intents: model?.intents ?? model?.outcomes ?? [],
        outcomes: model?.outcomes ?? [],
        constraints: model?.constraints ?? [],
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
  const recentCommits = repoRoot
    ? safeExec('git', ['-C', repoRoot, 'log', '-n', '10', '--oneline', 'origin/main'], repoRoot)
    : '';
  const openPrs = repoRoot
    ? safeExec('gh', ['pr', 'list', '--limit', '10', '--json', 'number,title,url'], repoRoot)
    : '';

  const prompt = buildScoutPrompt({
    project,
    missionText,
    openTasks,
    deferredTasks,
    recentCommits,
    openPrs,
    budget,
    configPath,
    clientScriptPath,
    repoRoot,
  });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const scoutCwd = path.join(baseDir, 'scout-cwd');
  mkdirSync(scoutCwd, { recursive: true });
  const promptPath = path.join(baseDir, 'prompts', `scout-${project}-${ts}.md`);
  mkdirSync(path.dirname(promptPath), { recursive: true });
  writeFileSync(promptPath, prompt, 'utf8');
  const logPath = path.join(baseDir, 'logs', `scout-${project}-${ts}.log`);

  log(`scout[${project}]: starting (budget=${budget}, model=${scoutModel}, log=${logPath})`);

  return new Promise((resolve) => {
    const child = spawnCliAgent({
      agentKind: 'opencode',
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
  const model =
    values.model ||
    (agentKind === 'claude'
      ? DEFAULT_SUPERVISOR_OPTIONS.claudeModel
      : DEFAULT_SUPERVISOR_OPTIONS.opencodeModel);
  const scoutModel = values['scout-model'] || DEFAULT_SUPERVISOR_OPTIONS.opencodeModel;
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
  let stopping = false;

  const pruneOutcomes = (nowMs) => {
    const cutoff = nowMs - 30 * 60_000;
    while (recentOutcomes.length > 0 && recentOutcomes[0].atMs < cutoff) {
      recentOutcomes.shift();
    }
  };

  const saveStatus = () => {
    const cpuCount = cpus().length || 1;
    const load1m = loadavg()[0] || 0;
    writeStatusAtomic(statusPath, {
      pid: process.pid,
      machine,
      nodeId: nodeConfig.nodeId,
      agentKind,
      model,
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
      activeWorkers: [...activeWorkers.values()].map((w) => ({
        workerId: w.workerId,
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
      const report = kernel.detectCodingAgents ? kernel.detectCodingAgents() : [];
      const capacity = kernel.readMachineCapacitySnapshot
        ? kernel.readMachineCapacitySnapshot()
        : {
            cpuCount: cpus().length || 1,
            loadAvg1m: loadavg()[0] || 0,
            activeSlots: activeWorkers.size,
            waitingJobs: 0,
            quiesced: false,
            pools: [],
          };
      await client.heartbeat(report, { capacity });
    } catch (err) {
      log(`heartbeat warning: ${err?.message || err}`);
    }
  };

  const launchWorker = async (project, task) => {
    const repoRoot = repos[project];
    if (!repoRoot || !existsSync(repoRoot)) {
      log(`worker skip: no local repo configured for ${project}, releasing ${task.id}`);
      await client
        .releaseTask(project, task.id, { reason: `No local repo configured on ${machine}` })
        .catch(() => {});
      return;
    }

    workerSeq += 1;
    const workerId = `${machine}-w${workerSeq}`;
    const shortId = String(task.id)
      .replace(/^task_/, '')
      .slice(0, 8);
    const worktreePath = path.join(baseDir, 'worktrees', `${project}-${shortId}-${workerId}`);
    const branchName = `auto/${workerId}-${project}-${shortId}`;

    safeExec('git', ['-C', repoRoot, 'fetch', '-q', 'origin', 'main'], repoRoot);
    try {
      execFileSync(
        'git',
        ['-C', repoRoot, 'worktree', 'add', '-q', '-b', branchName, worktreePath, 'origin/main'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
        },
      );
    } catch (err) {
      log(`worktree add failed for ${project}/${task.id}: ${err?.message || err}`);
      await client
        .releaseTask(project, task.id, { reason: `Worktree creation failed on ${machine}` })
        .catch(() => {});
      return;
    }

    let taskContextJson = '';
    try {
      const ctx = await client.getTaskContext(project, task.id, { full: true });
      taskContextJson = JSON.stringify(ctx, null, 2);
    } catch {
      taskContextJson = '';
    }

    const prompt = buildWorkerPrompt({
      project,
      task,
      taskContextJson,
      worktreePath,
      branchName,
      machine,
      workerId,
      agentKind,
      configPath,
      clientScriptPath,
      coordScriptPath,
    });
    const promptPath = path.join(baseDir, 'prompts', `${workerId}-${project}-${shortId}.md`);
    writeFileSync(promptPath, prompt, 'utf8');
    const logPath = path.join(baseDir, 'logs', `${workerId}-${project}-${shortId}.log`);

    const child = spawnCliAgent({
      agentKind,
      model,
      prompt,
      cwd: worktreePath,
      logPath,
      direnvDir,
    });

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
      pid: child.pid,
      project,
      taskId: task.id,
      title: task.title,
      worktreePath,
      branchName,
      logPath,
      startedAt: new Date().toISOString(),
    };
    activeWorkers.set(workerId, entry);
    saveStatus();
    log(
      `started ${workerId} pid=${child.pid} ${project}/${task.id} branch=${branchName} log=${logPath}`,
    );

    child.once('close', async (code) => {
      clearInterval(renewTimer);
      clearTimeout(timeoutTimer);
      activeWorkers.delete(workerId);
      const nowMs = Date.now();
      let ok = false;
      let conflict = false;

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
            await client
              .setTaskLinks(project, task.id, { prUrls: [prUrl], merge: true })
              .catch(() => {});
            await client
              .completeTask(project, task.id, {
                summary: `Autonomous worker ${workerId} opened PR ${prUrl} (exit=${code}).`,
              })
              .catch(() => {});
            ok = true;
            log(`worker ${workerId} finalized ${project}/${task.id} with PR ${prUrl}`);
          } else {
            await client
              .releaseTask(project, task.id, {
                reason: `Autonomous worker ${workerId} exited (code=${code}) without opening a PR.`,
              })
              .catch(() => {});
            log(`worker ${workerId} released ${project}/${task.id} (exit=${code}, no PR)`);
          }
        }
      } finally {
        const dirty = safeExec('git', ['-C', worktreePath, 'status', '--porcelain'], worktreePath);
        if (dirty === '') {
          safeExec('git', ['-C', repoRoot, 'worktree', 'remove', worktreePath], repoRoot);
        } else {
          log(`worker ${workerId} left dirty worktree at ${worktreePath} for inspection`);
        }
        recentOutcomes.push({ atMs: nowMs, ok, conflict });
        pruneOutcomes(nowMs);
        saveStatus();
      }
    });
  };

  const tick = async () => {
    if (stopping) return;
    const nowMs = Date.now();
    pruneOutcomes(nowMs);

    let totalClaimable = 0;
    for (const project of projects) {
      let tasks = [];
      try {
        const res = await client.listTasks(project);
        tasks = Array.isArray(res?.tasks) ? res.tasks : Array.isArray(res) ? res : [];
      } catch (err) {
        log(`listTasks[${project}] warning: ${err?.message || err}`);
        continue;
      }
      const claimable = countClaimableTasks(tasks);
      totalClaimable += claimable;

      if (scoutEnabled && !activeScout && scoutProjects.includes(project)) {
        const decision = shouldScoutReplenish({
          tasks,
          lowWaterMark,
          maxOpenTasks,
          lastScoutAtMs: lastScoutByProject.get(project) || 0,
          nowMs,
          scoutCooldownMs,
        });
        if (decision.shouldRun) {
          lastScoutByProject.set(project, nowMs);
          activeScout = { project, startedAt: new Date().toISOString(), budget: decision.budget };
          saveStatus();
          runOneScout({
            client,
            project,
            repoRoot: repos[project] || '',
            budget: decision.budget,
            configPath,
            baseDir,
            scoutModel,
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

    const recentSuccesses = recentOutcomes.filter((o) => o.ok).length;
    const recentFailures = recentOutcomes.filter((o) => !o.ok).length;
    const recentConflicts = recentOutcomes.filter((o) => o.conflict).length;
    const decision = computeAdaptiveTargetConcurrency({
      currentTarget,
      activeWorkers: activeWorkers.size,
      claimableTasks: totalClaimable,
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
        `adaptive concurrency: ${currentTarget} -> ${decision.nextTarget} (${decision.action}: ${decision.reason}, claimable=${totalClaimable}, active=${activeWorkers.size})`,
      );
      currentTarget = decision.nextTarget;
      if (decision.action === 'scale_up') {
        lastScaleUpAtMs = nowMs;
      }
    }
    lastScaleReason = decision.reason;

    while (activeWorkers.size < currentTarget && !stopping) {
      let claimedAny = false;
      for (const project of projects) {
        if (activeWorkers.size >= currentTarget) break;
        if (!repos[project]) continue;
        try {
          const res = await client.claimNextTask(project, { agentId: agentKind, leaseMs });
          if (res?.claimed && res.task) {
            claimedAny = true;
            await launchWorker(project, res.task);
          }
        } catch (err) {
          log(`claimNextTask[${project}] warning: ${err?.message || err}`);
        }
      }
      if (!claimedAny) break;
    }

    saveStatus();
  };

  log(
    `supervisor starting pid=${process.pid} machine=${machine} agent=${agentKind} model=${model} projects=[${projects.join(',')}] workers=${currentTarget} (min=${minWorkers}, max=${maxWorkers}) scout=${scoutEnabled}`,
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
    console.log('Usage: node scripts/lan-team.mjs <supervise|scout|status> [options]');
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
    const scoutModel =
      parsed.values['scout-model'] ||
      parsed.values.model ||
      DEFAULT_SUPERVISOR_OPTIONS.opencodeModel;
    const direnvDir = parsed.values['direnv-dir'] ? expandHome(parsed.values['direnv-dir']) : '';
    const res = await runOneScout({
      client,
      project,
      repoRoot: parsed.repos[project] || parsed.values['repo-root'] || '',
      budget,
      configPath,
      baseDir,
      scoutModel,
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
