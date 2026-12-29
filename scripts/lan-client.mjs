#!/usr/bin/env node
/**
 * IntentMeans LAN team node client CLI.
 *
 * Reads the per-node config written by lan-join.mjs (default
 * ~/.intentmeans/lan-node.json), detects locally installed coding agents
 * without reading credential values, and talks to the LAN coordinator via
 * LanTeamClient. The `agents` command works offline without a config file.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  cursorScopeKey,
  cursorStatePath,
  deliverAndAdvanceCursor,
  deliverAndSaveState,
  getSavedCacheToken,
  getSavedCursor,
  readCursorState,
  resolveConfigDir,
  withSavedCacheToken,
  writeCursorState,
} from './lan-state.mjs';

const USAGE = `Usage:
  node scripts/lan-client.mjs [--config <path>] <command> [options]

Commands:
  agents [--json]
      Detect locally installed & signed-in coding agents (offline).
  heartbeat [--with-capacity] [--lock-root <dir>] [--cap <c1,c2>]
    [--interval <sec>] [--renew-tasks <proj:taskId,...>] [--json]
      Re-detect local agents and heartbeat to the coordinator. With
      --with-capacity, also attach a lightweight machine capacity snapshot
      (slot pools, CPU/memory/disk, quiesce state) read from --lock-root;
      the snapshot carries no slot tokens, labels, or credentials. With
      --cap, also advertise extra node capabilities for task suitability.
      Without --interval/--renew-tasks this stays a one-shot heartbeat.
      With --renew-tasks, renew the lease of each listed claimed task (owned
      by this node) after the heartbeat; with --interval, repeat the
      heartbeat (and any renewals) every <sec> seconds until interrupted.
  nodes [--json]
      List all joined nodes and their advertised agents.
  projects [--json]
      List projects on the coordinator.
  overview [--json]
      Unified multi-Mac parallelism & health overview: nodes (online vs
      stale, agents, capacity), per-project task/file-claim/proposal
      counts, and totals. --json prints the raw overview JSON.
  claim --project <p> --branch <b> --files <f1,f2> [--worktree <w>] [--agent <id>] [--json]
      Claim files on a branch; conflicts with other nodes/agents fail.
  release --project <p> --claim <id> --version <v> [--json]
      Release a claim with optimistic-concurrency version checking.
  publish --project <p> --kind <k> --summary <s> [--json]
      Publish an update event to a project.
  poll --project <p> [--since <seq>] [--json]
      Poll project events after a sequence cursor (default 0).
  propose-intent --project <p> --title <t> --rationale <r>
      [--proposal-kind <intent|high_risk_means>] [--target-decision <id>] [--json]
      Propose an intent change (or a high-risk means change against
      --target-decision) for human owner approval.
  tasks --project <p> [--status <s>] [--ranked] [--suitable] [--stale] [--unlinked] [--stalled] [--unacked] [--no-progress-ms <ms>] [--unacked-ms <ms>] [--intent <id>] [--cap <c1,c2>] [--json]
      List shared queue tasks for a project. --stale lists only claimed
      tasks whose lease has expired. --unlinked lists only tasks with no
      linked intent (intentId null or empty). --intent <id> lists only tasks
      whose intentId equals <id> (passes ?intentId=<id>). --intent and
      --unlinked cannot be combined. --stalled lists only stalled tasks
      (passes ?stalled=true); --unacked lists only tasks with unacked
      directives (passes ?unacked=true). --no-progress-ms <ms> and
      --unacked-ms <ms> tune the stalled thresholds (pass ?noProgressMs=<ms>
      and ?unackedMs=<ms>).
  task-create --project <p> --title <t> [--intent <id>] [--priority <n>] [--require-cap <c1,c2>] [--require-agent <a>] [--prefer-agent <a>] [--files <f1,f2>] [--description <d> | --description-file <path>] [--json]
      Warns on stderr when --intent is omitted. JSON stdout stays machine-readable.
      Create a ranked shared task tied to an intent.
  task-claim-next --project <p> [--agent <a>] [--cap <c1,c2>] [--intent <id>] [--lease-ms <ms>] [--json]
      Atomically claim the highest-ranked suitable open task.
  task-claim --project <p> --task <id> [--agent <a>] [--cap <c1,c2>] [--lease-ms <ms>] [--json]
      Atomically claim a specific open task.
  task-complete --project <p> --task <id> [--summary <s> | --summary-file <path>] [--failed] [--json]
      Complete (or fail with --failed) a claimed task. --summary-file reads a
      multi-line markdown result summary from a file (at most 2000 characters).
      Pass only one of --summary or --summary-file.
  task-update --project <p> --task <id> [--intent <intentId>] [--description <d> | --description-file <path>]
      [--expected-version <n>] [--json]
      Link a task to an intent by updating its intentId. The intent must exist in the project.
      --description/--description-file replaces the task description (for example
      multi-line markdown goal and success criteria, at most 4000 characters).
      At least one of --intent or --description/--description-file is required;
      pass only one of --description or --description-file.
      --expected-version is optional; the current task version is read when omitted.
  task-release --project <p> --task <id> [--reason <r> | --reason-file <path>] [--json]
      Release a claimed task back to the open queue. --reason-file reads a
      multi-line markdown release reason from a file (at most 2000 characters).
      Pass only one of --reason or --reason-file.
  task-renew --project <p> --task <id> [--lease-ms <ms>] [--json]
      Renew the lease on a claimed task (claiming node only).
  task-reclaim --project <p> --task <id> [--agent <a>] [--lease-ms <ms>] [--release] [--json]
      Reclaim an expired-lease claimed task for this node; with
      --release, return it to the open queue instead. Fails with 409
      while the lease is still active.
  model --project <p> [--json]
      Full-model project summary (intent, outcomes, constraints, repos).
  outcome --project <p> --outcome <id> [--json]
      One model outcome with its decisions (means), evidence, and tasks.
  means --project <p> [--json]
      Model decisions plus provisional operating means for a project.
  evidence --project <p> [--target-type <t>] [--target-id <id>] [--json]
      Model evidence rows for a project.
  task-context --project <p> --task <id> [--json]
      Task with resolved parent intent, outcomes, means, evidence, and PRs.
  task-link --project <p> --task <id> [--outcomes <a,b>] [--decisions <a,b>]
      [--means <a,b>] [--evidence <a,b>] [--prs <url,...>] [--code <p1,p2>]
      [--intent <label>] [--merge|--replace] [--json]
      Persist task relationships to the full model (never changes intent
      content or approval status). Workers may add links. Default is the
      historical per-field replace (PUT); --merge (PATCH) unions the given
      lists into the stored lists so adding a PR link cannot wipe existing
      outcome/decision/evidence links.
  decision-create --project <p> --outcome <id> --question <q>
      [--id <id>] [--surface <s>] [--status <s>] [--contenders '<json-array>']
      [--provisional <contender-id>] [--constraints <c1,c2>] [--triggers <t1,t2>]
      [--external-ref <ref>] [--max-rounds <n>] [--task <task-id>] [--json]
      Create a provisional means / cage-match decision in the writable model
      store (alias: means-create). Workers may only use open,
      awaiting_real_surface, or revisit_flagged status and may not set a
      verdict; certifying/retiring requires an intent-proposals submission.
  decision-update --project <p> --decision <id> --expected-version <n>
      [--question <q>] [--status <s>] [--surface <s>] [--contenders '<json-array>']
      [--provisional <contender-id>] [--constraints <c1,c2>] [--triggers <t1,t2>]
      [--external-ref <ref>] [--max-rounds <n>] [--json]
      Update a provisional decision with optimistic concurrency (alias:
      means-update). Stale versions answer 409.
  evidence-record --project <p> --target-type <outcome|constraint|decision|contender>
      --target-id <id> --kind <k> --result <pass|fail|partial|info> --uri <uri>
      [--metrics '<json-object>'] [--head-sha <sha>] [--repo <owner/repo>]
      [--review-surface <automated>] [--env-tier <offline_ci|local_gpu|headset_live>]
      [--task <task-id>] [--json]
      Record structured evidence in the writable model store. Workers may
      not use tier real_surface_verdict or review surfaces web_reviewed /
      headset_worn.

Options:
  --config <path>   Node config file (default ~/.intentmeans/lan-node.json).
  --server <url>    Coordinator URL override (default from config file).
  --tls-cert <value> Pinned TLS certificate override: compact base64url DER
                    or a PEM file path; defaults to tlsCertPem saved in the
                    node config by lan-join over pinned HTTPS.
  --tls-pin <fp>    TLS certificate SHA-256 fingerprint cross-check override
                    (sha256:<64 hex>); defaults to tlsFingerprint saved in
                    the node config by lan-join over pinned HTTPS.
  --with-capacity   heartbeat only: attach a lightweight machine capacity
                    snapshot (see above). Optional; omit for a plain
                    backwards-compatible heartbeat.
  --lock-root <dir> heartbeat --with-capacity only: machine-coordination
                    lock root to read the snapshot from (default: the
                    resolved IntentMeans/OpenClinXR lock root).
  --cap <c1,c2>     heartbeat/tasks/task-claim-next/task-claim: comma-separated
                    node capabilities to advertise or filter by.
  --interval <sec>  heartbeat only: repeat the heartbeat every <sec> seconds
                    (clamped to at least 1s) until Ctrl-C/SIGTERM or repeated
                    heartbeat failures; omit for a one-shot heartbeat.
  --renew-tasks <p:t,...>
                    heartbeat only: comma-separated proj:taskId pairs whose
                    claimed-task leases this node renews on each heartbeat.
  --json            Print machine-readable JSON. In heartbeat --interval
                    mode, one JSON tick summary is printed per line.
  -h, --help        Show this help.
`;

const VALUE_ALIASES = new Map([
  ['config', 'config'],
  ['config-path', 'config'],
  ['server', 'server'],
  ['server-url', 'server'],
  ['serverUrl', 'server'],
  ['url', 'server'],
  ['base-url', 'server'],
  ['project', 'project'],
  ['project-id', 'project'],
  ['branch', 'branch'],
  ['files', 'files'],
  ['paths', 'files'],
  ['path', 'files'],
  ['ttl-ms', 'ttl'],
  ['ttlMs', 'ttl'],
  ['lease-ms', 'lease-ms'],
  ['leaseMs', 'lease-ms'],
  ['lease_ms', 'lease-ms'],
  ['interval', 'interval'],
  ['interval-sec', 'interval'],
  ['intervalSec', 'interval'],
  ['renew-tasks', 'renew-tasks'],
  ['renewTasks', 'renew-tasks'],
  ['worktree', 'worktree'],
  ['agent', 'agent'],
  ['agent-id', 'agent'],
  ['claim', 'claim'],
  ['claim-id', 'claim'],
  ['version', 'version'],
  ['expected-version', 'version'],
  ['kind', 'kind'],
  ['summary', 'summary'],
  ['message', 'summary'],
  ['summary-file', 'summary-file'],
  ['summaryFile', 'summary-file'],
  ['symbols', 'symbols'],
  ['since', 'since'],
  ['since-seq', 'since'],
  ['lock-root', 'lock-root'],
  ['lockRoot', 'lock-root'],
  ['title', 'title'],
  ['rationale', 'rationale'],
  ['description', 'rationale'],
  ['description-file', 'description-file'],
  ['content', 'rationale'],
  ['tls-pin', 'tls-pin'],
  ['tlsPin', 'tls-pin'],
  ['tls-fingerprint', 'tls-pin'],
  ['tlsFingerprint', 'tls-pin'],
  ['tls-cert', 'tls-cert'],
  ['tlsCert', 'tls-cert'],
  ['tls-cert-pem', 'tls-cert'],
  ['status', 'status'],
  ['intent', 'intent'],
  ['intent-id', 'intent'],
  ['intentId', 'intent'],
  ['cap', 'cap'],
  ['caps', 'cap'],
  ['capabilities', 'cap'],
  ['capability', 'cap'],
  ['priority', 'priority'],
  ['require-cap', 'require-cap'],
  ['require-caps', 'require-cap'],
  ['required-capabilities', 'require-cap'],
  ['requiredCapability', 'require-cap'],
  ['require-agent', 'require-agent'],
  ['required-agent', 'require-agent'],
  ['prefer-agent', 'prefer-agent'],
  ['preferred-agent', 'prefer-agent'],
  ['task', 'task'],
  ['task-id', 'task'],
  ['taskId', 'task'],
  ['reason', 'reason'],
  ['reason-file', 'reason-file'],
  ['reasonFile', 'reason-file'],
  ['outcome', 'outcome'],
  ['outcome-id', 'outcome'],
  ['outcomes', 'outcomes'],
  ['decisions', 'decisions'],
  ['decision', 'decisions'],
  ['means', 'means'],
  ['evidence', 'evidence'],
  ['evidence-ids', 'evidence'],
  ['prs', 'prs'],
  ['pull-requests', 'prs'],
  ['pr-links', 'prs'],
  ['code', 'code'],
  ['code-paths', 'code'],
  ['target-type', 'target-type'],
  ['target-id', 'target-id'],
  ['min-priority', 'minPriority'],
  ['minPriority', 'minPriority'],
  ['no-progress-ms', 'no-progress-ms'],
  ['noProgressMs', 'no-progress-ms'],
  ['unacked-ms', 'unacked-ms'],
  ['unackedMs', 'unacked-ms'],
  ['question', 'question'],
  ['id', 'decision-id'],
  ['decision-id', 'decision-id'],
  ['surface', 'surface'],
  ['status_', 'status'],
  ['contenders', 'contenders'],
  ['provisional', 'provisional'],
  ['provisional-contender', 'provisional'],
  ['provisional-contender-id', 'provisional'],
  ['provisionalContenderId', 'provisional'],
  ['constraints', 'constraints'],
  ['constraint-ids', 'constraints'],
  ['triggers', 'triggers'],
  ['external-ref', 'external-ref'],
  ['externalRef', 'external-ref'],
  ['external', 'external-ref'],
  ['max-rounds', 'max-rounds'],
  ['maxRounds', 'max-rounds'],
  ['budget', 'max-rounds'],
  ['result', 'result'],
  ['metrics', 'metrics'],
  ['head-sha', 'head-sha'],
  ['headSha', 'head-sha'],
  ['repo', 'repo'],
  ['repo-full-name', 'repo'],
  ['review-surface', 'review-surface'],
  ['reviewSurface', 'review-surface'],
  ['env-tier', 'env-tier'],
  ['environment-tier', 'env-tier'],
  ['environmentTier', 'env-tier'],
  ['uri', 'uri'],
  ['mode', 'mode'],
  ['proposal-kind', 'proposal-kind'],
  ['proposalKind', 'proposal-kind'],
  ['target-decision', 'target-decision'],
  ['targetDecisionId', 'target-decision'],
  ['wait-ms', 'wait-ms'],
  ['waitMs', 'wait-ms'],
  ['exclude-node', 'exclude-node'],
  ['excludeNode', 'exclude-node'],
  ['exclude-agent', 'exclude-agent'],
  ['excludeAgent', 'exclude-agent'],
  ['cursor-state', 'cursor-state'],
  ['cursorState', 'cursor-state'],
  ['max-tasks', 'max-tasks'],
  ['maxTasks', 'max-tasks'],
  ['interval-ms', 'interval-ms'],
  ['intervalMs', 'interval-ms'],
]);
const GLOBAL_VALUE_FLAGS = new Set(['config', 'server', 'tls-pin', 'tls-cert', 'lock-root']);
const BOOLEAN_FLAGS = new Set([
  'full',
  'cached',
  'exclude-self',
  'quiet',
  'json',
  'help',
  'with-capacity',
  'ranked',
  'suitable',
  'stale',
  'unlinked',
  'stalled',
  'unacked',
  'release',
  'failed',
  'merge',
  'replace',
  'deferred',
  'hold',
]);
const COMMAND_BOOLEAN_VALUES = {
  heartbeat: new Set(['with-capacity']),
  'task-create': new Set(['deferred', 'hold']),
  'task-defer': new Set(['hold']),
  'task-hold': new Set(['hold']),
  'task-complete': new Set(['failed']),
  'task-reclaim': new Set(['release']),
  'task-link': new Set(['merge', 'replace']),
  poll: new Set(['full', 'exclude-self']),
  inbox: new Set(['full', 'exclude-self', 'quiet']),
  watch: new Set(['full', 'exclude-self', 'quiet']),
  'task-context': new Set(['full']),
  tasks: new Set([
    'ranked',
    'suitable',
    'stale',
    'unlinked',
    'stalled',
    'unacked',
    'full',
    'cached',
  ]),
};
const COMMAND_VALUES = {
  agents: new Set(['config', 'server', 'tls-pin', 'tls-cert']),
  heartbeat: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'lock-root',
    'cap',
    'interval',
    'renew-tasks',
  ]),
  nodes: new Set(['config', 'server', 'tls-pin', 'tls-cert']),
  projects: new Set(['config', 'server', 'tls-pin', 'tls-cert']),
  overview: new Set(['config', 'server', 'tls-pin', 'tls-cert']),
  claim: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'branch',
    'files',
    'worktree',
    'agent',
    'ttl',
  ]),
  release: new Set(['config', 'server', 'tls-pin', 'tls-cert', 'project', 'claim', 'version']),
  publish: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'kind',
    'summary',
    'files',
    'agent',
    'symbols',
  ]),
  poll: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'since',
    'wait-ms',
    'limit',
    'task',
    'kind',
    'exclude-node',
    'exclude-agent',
    'agent',
    'cursor-state',
  ]),
  inbox: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'since',
    'wait-ms',
    'limit',
    'task',
    'kind',
    'exclude-node',
    'exclude-agent',
    'agent',
    'cursor-state',
    'max-tasks',
  ]),
  watch: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'since',
    'wait-ms',
    'limit',
    'task',
    'kind',
    'exclude-node',
    'exclude-agent',
    'agent',
    'cursor-state',
    'interval-ms',
    'max-tasks',
  ]),
  'propose-intent': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'title',
    'rationale',
    'agent',
    'proposal-kind',
    'target-decision',
  ]),
  tasks: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'status',
    'intent',
    'cap',
    'agent',
    'minPriority',
    'no-progress-ms',
    'unacked-ms',
  ]),
  'task-create': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'title',
    'intent',
    'priority',
    'require-cap',
    'require-agent',
    'prefer-agent',
    'files',
    'status',
    'rationale',
    'description-file',
  ]),
  'task-claim-next': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'agent',
    'cap',
    'intent',
    'minPriority',
    'lease-ms',
  ]),
  'task-claim': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'agent',
    'cap',
    'lease-ms',
  ]),
  'task-complete': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'summary',
    'summary-file',
  ]),
  'task-update': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'intent',
    'status',
    'version',
    'rationale',
    'description-file',
  ]),
  'task-defer': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'reason',
    'reason-file',
    'version',
  ]),
  'task-hold': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'reason',
    'reason-file',
    'version',
  ]),
  'task-release': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'reason',
    'reason-file',
  ]),
  'task-renew': new Set(['config', 'server', 'tls-pin', 'tls-cert', 'project', 'task', 'lease-ms']),
  'task-reclaim': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'agent',
    'lease-ms',
  ]),
  model: new Set(['config', 'server', 'tls-pin', 'tls-cert', 'project']),
  outcome: new Set(['config', 'server', 'tls-pin', 'tls-cert', 'project', 'outcome']),
  means: new Set(['config', 'server', 'tls-pin', 'tls-cert', 'project']),
  evidence: new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'target-type',
    'target-id',
  ]),
  'task-context': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'agent',
    'cursor-state',
  ]),
  'task-link': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'task',
    'outcomes',
    'decisions',
    'means',
    'evidence',
    'prs',
    'code',
    'intent',
    'mode',
  ]),
  'decision-create': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'outcome',
    'question',
    'decision-id',
    'surface',
    'status',
    'contenders',
    'provisional',
    'constraints',
    'triggers',
    'external-ref',
    'max-rounds',
    'task',
  ]),
  'means-create': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'outcome',
    'question',
    'decision-id',
    'surface',
    'status',
    'contenders',
    'provisional',
    'constraints',
    'triggers',
    'external-ref',
    'max-rounds',
    'task',
  ]),
  'decision-update': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'decisions',
    'decision-id',
    'version',
    'question',
    'outcome',
    'surface',
    'status',
    'contenders',
    'provisional',
    'constraints',
    'triggers',
    'external-ref',
    'max-rounds',
    'task',
  ]),
  'means-update': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'decisions',
    'decision-id',
    'version',
    'question',
    'outcome',
    'surface',
    'status',
    'contenders',
    'provisional',
    'constraints',
    'triggers',
    'external-ref',
    'max-rounds',
    'task',
  ]),
  'evidence-record': new Set([
    'config',
    'server',
    'tls-pin',
    'tls-cert',
    'project',
    'target-type',
    'target-id',
    'kind',
    'result',
    'uri',
    'metrics',
    'head-sha',
    'repo',
    'review-surface',
    'env-tier',
    'task',
  ]),
};

class UsageError extends Error {}

let kernelPromise;
function loadKernel() {
  kernelPromise ??= import(new URL('../packages/kernel/dist/index.js', import.meta.url).href).catch(
    (error) => {
      throw new Error(
        `Failed to load ../packages/kernel/dist/index.js (${error instanceof Error ? error.message : String(error)}). ` +
          'Build the kernel first: pnpm --filter @intentmeans/kernel build',
      );
    },
  );
  return kernelPromise;
}

function expandHome(target) {
  if (target === '~') {
    return homedir();
  }
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
}

function readFlagValue(argv, index, rawName, inline) {
  if (inline !== undefined) {
    if (inline === '') {
      throw new UsageError(`Missing value for --${rawName}`);
    }
    return { value: inline, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`Missing value for --${rawName}`);
  }
  return { value, nextIndex: index + 1 };
}

function parseCommandFlags(rest, command) {
  const allowed = COMMAND_VALUES[command];
  const values = {};
  const booleans = new Set();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? '';
    if (token === '-h' || token === '--help') {
      booleans.add('help');
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(rawName)) {
      const allowedBooleans = COMMAND_BOOLEAN_VALUES[command];
      if (
        rawName !== 'json' &&
        rawName !== 'help' &&
        (allowedBooleans === undefined || !allowedBooleans.has(rawName))
      ) {
        throw new UsageError(`Unknown option for ${command}: --${rawName}`);
      }
      if (inline === undefined || inline === 'true') {
        booleans.add(rawName);
      } else if (inline !== 'false') {
        throw new UsageError(`Option --${rawName} does not take a value: ${inline}`);
      }
      continue;
    }
    const canonical = VALUE_ALIASES.get(rawName);
    if (canonical === undefined || !allowed.has(canonical)) {
      throw new UsageError(`Unknown option for ${command}: --${rawName}`);
    }
    const read = readFlagValue(rest, i, rawName, inline);
    i = read.nextIndex;
    values[canonical] = read.value;
  }
  return { values, booleans };
}

function parseArgs(argv) {
  const leading = {};
  const leadingBooleans = new Set();
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? '';
    if (token === '-h' || token === '--help' || token === 'help') {
      return { command: '__help', values: leading, booleans: new Set(['help']) };
    }
    if (!token.startsWith('--')) {
      break;
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(rawName)) {
      if (rawName === 'help') {
        return { command: '__help', values: leading, booleans: new Set(['help']) };
      }
      if (inline === undefined || inline === 'true') {
        leadingBooleans.add(rawName);
      }
      index += 1;
      continue;
    }
    const canonical = VALUE_ALIASES.get(rawName);
    if (canonical === undefined || !GLOBAL_VALUE_FLAGS.has(canonical)) {
      throw new UsageError(`Unknown option before command: --${rawName}`);
    }
    const read = readFlagValue(argv, index, rawName, inline);
    leading[canonical] = read.value;
    index = read.nextIndex + 1;
  }
  const rawCommand = argv[index];
  if (rawCommand === undefined) {
    throw new UsageError('Missing command');
  }
  const command = rawCommand.replace(/_/g, '-');
  if (!Object.hasOwn(COMMAND_VALUES, command)) {
    throw new UsageError(`Unknown command: ${rawCommand}`);
  }
  const parsed = parseCommandFlags(argv.slice(index + 1), command);
  const values = { ...leading, ...parsed.values };
  const booleans = new Set([...leadingBooleans, ...parsed.booleans]);
  return {
    command: booleans.has('help') ? '__help' : command,
    values,
    booleans,
  };
}

function requireValue(values, name) {
  const value = values[name];
  if (value === undefined || value === '') {
    throw new UsageError(`Missing required option: --${name}`);
  }
  return value;
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

function resolveConfigPath(values) {
  return values.config !== undefined && values.config.trim() !== ''
    ? path.resolve(expandHome(values.config.trim()))
    : defaultConfigPath();
}

function loadConfig(values) {
  const configPath = resolveConfigPath(values);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(
      `Node config not found or invalid at ${configPath}. ` +
        'Join the team first: node scripts/lan-join.mjs --server <url> --code <CODE>',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Node config at ${configPath} must be a JSON object`);
  }
  const serverUrlRaw =
    values.server ?? parsed.serverUrl ?? parsed.server ?? parsed.baseUrl ?? parsed.url;
  const nodeToken = parsed.token;
  if (typeof serverUrlRaw !== 'string' || serverUrlRaw.trim() === '') {
    throw new Error(`Node config at ${configPath} does not contain a server URL`);
  }
  if (typeof nodeToken !== 'string' || nodeToken === '') {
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
    token: nodeToken,
    nodeId: typeof parsed.nodeId === 'string' ? parsed.nodeId : undefined,
    role: parsed.role === 'owner' || parsed.role === 'agent-worker' ? parsed.role : undefined,
    tlsFingerprint: savedPin,
    tlsCertPem: savedCert,
  };
}

// Resolve a --tls-cert value or a saved cert: inline PEM, compact
// base64url DER, or a path to a file containing either. Returns canonical PEM.
function resolveTlsCertInput(kernel, raw) {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return kernel.decodeCertDerBase64Url(trimmed);
  }
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate)) {
    return kernel.decodeCertDerBase64Url(readFileSync(candidate, 'utf8').trim());
  }
  return kernel.decodeCertDerBase64Url(trimmed);
}

function makeClient(kernel, values) {
  const config = loadConfig(values);
  const explicitPin =
    typeof values['tls-pin'] === 'string' && values['tls-pin'].trim() !== ''
      ? values['tls-pin'].trim()
      : null;
  const explicitCert =
    typeof values['tls-cert'] === 'string' && values['tls-cert'].trim() !== ''
      ? values['tls-cert'].trim()
      : null;
  const savedCert = typeof config.tlsCertPem === 'string' ? config.tlsCertPem : null;
  const savedPin = typeof config.tlsFingerprint === 'string' ? config.tlsFingerprint : null;
  const hasExplicit = explicitPin !== null || explicitCert !== null;
  const hasAnyPinMaterial = hasExplicit || savedCert !== null || savedPin !== null;
  let tlsFingerprint = null;
  let tlsCertPem = null;
  if (hasAnyPinMaterial) {
    let protocol = null;
    let hostname = '';
    try {
      const parsed = new URL(config.serverUrl);
      protocol = parsed.protocol;
      hostname = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    } catch {
      protocol = null;
    }
    if (protocol !== 'https:') {
      const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
      if (!hasExplicit && isLoopback) {
        // A saved cert/pin from an earlier HTTPS join must not block the
        // loopback HTTP + SSH-tunnel mode; the credential stays on
        // loopback inside the tunnel and no pin is applicable.
        tlsFingerprint = null;
        tlsCertPem = null;
      } else {
        throw new UsageError(
          `--tls-cert/--tls-pin requires an https:// server URL (config serverUrl is "${config.serverUrl}"). ` +
            'Use the saved pinned https:// server from lan-join, or drop --tls-cert/--tls-pin for loopback http:// over an SSH tunnel.',
        );
      }
    } else {
      const certRaw = explicitCert ?? savedCert;
      if (certRaw !== null) {
        tlsCertPem = resolveTlsCertInput(kernel, certRaw);
        tlsFingerprint = kernel.computeCertFingerprintSha256(tlsCertPem);
        const pinToCheck = explicitPin ?? (savedCert === null ? savedPin : null);
        if (pinToCheck !== null) {
          const normalized = kernel.normalizeCertFingerprintSha256(pinToCheck);
          if (normalized !== tlsFingerprint) {
            throw new Error(
              `TLS certificate fingerprint mismatch: expected ${normalized}, certificate fingerprint is ${tlsFingerprint}`,
            );
          }
        }
      } else {
        const rawPin = explicitPin ?? savedPin;
        tlsFingerprint = rawPin !== null ? kernel.normalizeCertFingerprintSha256(rawPin) : null;
      }
    }
  }
  return {
    config,
    client: new kernel.LanTeamClient({
      serverUrl: config.serverUrl,
      token: config.token,
      nodeId: config.nodeId,
      role: config.role,
      tlsFingerprint,
      tlsCertPem,
    }),
  };
}

function parseCommaList(name, value) {
  const parts = value.split(',').map((part) => part.trim());
  if (parts.some((part) => part === '')) {
    throw new UsageError(
      `Invalid --${name}: expected a comma-separated list without empty entries`,
    );
  }
  return parts;
}

function parseNonNegativeInteger(name, raw) {
  if (!/^\d+$/.test(raw.trim())) {
    throw new UsageError(`Invalid --${name}: expected a non-negative integer, got ${raw}`);
  }
  return Number(raw);
}

function parseInteger(name, raw) {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new UsageError(`Invalid --${name}: expected an integer, got ${raw}`);
  }
  return Number(raw);
}

function parsePositiveInteger(name, raw) {
  if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new UsageError(`Invalid --${name}: expected a positive integer, got ${raw}`);
  }
  return Number(raw);
}

function parseLeaseMsFlag(values) {
  return values['lease-ms'] !== undefined
    ? parsePositiveInteger('lease-ms', values['lease-ms'])
    : undefined;
}

function parseIntervalMsFlag(values) {
  if (values.interval === undefined) {
    return undefined;
  }
  const raw = values.interval.trim();
  if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
    throw new UsageError(
      `Invalid --interval: expected a positive number of seconds, got ${values.interval}`,
    );
  }
  // The kernel loop clamps this to its safe bounds (>= 1000ms).
  return Math.round(Number(raw) * 1000);
}

function parseRenewTasksFlag(raw) {
  return parseCommaList('renew-tasks', raw).map((entry) => {
    const separator = entry.indexOf(':');
    const projectId = separator > 0 ? entry.slice(0, separator).trim() : '';
    const taskId = separator > 0 ? entry.slice(separator + 1).trim() : '';
    if (projectId === '' || taskId === '') {
      throw new UsageError(`Invalid --renew-tasks entry "${entry}": expected <project>:<taskId>`);
    }
    return { projectId, taskId };
  });
}

// Strip ANSI escape sequences and replace terminal control characters
// (\r, \n, \t, \x00-\x1f, \x7f) with spaces so untrusted server-supplied
// strings (node/agent names, event kind/summary, ...) cannot forge extra
// terminal lines or smuggle escape sequences into human-readable output.
function sanitizeTerminal(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value);
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      // Skip an ANSI escape sequence: CSI (ESC [ ... final byte), OSC
      // (ESC ] ... BEL or ESC \), or a short ESC sequence of intermediate
      // bytes (0x20-0x2f) followed by one final printable byte.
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

const MAX_TASK_DESCRIPTION_LENGTH = 4000;
const MAX_TEXT_FILE_BYTES = 1024 * 1024;

function readTextFileOption(filePath, flag) {
  const resolved = path.resolve(expandHome(filePath));
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new UsageError(`Cannot read --${flag}: ${filePath} was not found`);
  }
  if (!stat.isFile()) {
    throw new UsageError(`Cannot read --${flag}: ${filePath} is not a file`);
  }
  if (stat.size > MAX_TEXT_FILE_BYTES) {
    throw new UsageError(
      `--${flag} ${filePath} is ${stat.size} bytes; refusing files larger than ${MAX_TEXT_FILE_BYTES} bytes`,
    );
  }
  try {
    return readFileSync(resolved, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UsageError(`Cannot read --${flag} ${filePath}: ${detail}`);
  }
}

const MAX_TASK_SUMMARY_LENGTH = 2000;

// Resolve an optional inline text flag or its --<flag>-file counterpart.
// Multi-line markdown from files is preserved verbatim.
function resolveTextFileOption(values, { inlineKey, inlineFlag, fileFlag, label, maxLength }) {
  const hasInline = values[inlineKey] !== undefined;
  const hasFile = values[fileFlag] !== undefined;
  if (hasInline && hasFile) {
    throw new UsageError(`Pass only one of --${inlineFlag} or --${fileFlag}`);
  }
  if (!hasInline && !hasFile) return undefined;
  const raw = hasFile ? readTextFileOption(values[fileFlag], fileFlag) : values[inlineKey];
  if (maxLength !== undefined && raw.length > maxLength) {
    throw new UsageError(
      `${label} is ${raw.length} characters; must be at most ${maxLength} characters. Shorten the ${label}${hasFile ? ` in --${fileFlag}` : ''}.`,
    );
  }
  return raw;
}

function resolveDescriptionOption(values) {
  const hasInline = values.rationale !== undefined;
  const hasFile = values['description-file'] !== undefined;
  if (hasInline && hasFile) {
    throw new UsageError('Pass only one of --description or --description-file');
  }
  if (!hasInline && !hasFile) return undefined;
  const raw = hasFile
    ? readTextFileOption(values['description-file'], 'description-file')
    : values.rationale;
  if (raw.length > MAX_TASK_DESCRIPTION_LENGTH) {
    throw new UsageError(
      `description is ${raw.length} characters; must be at most ${MAX_TASK_DESCRIPTION_LENGTH} characters. Shorten the description${hasFile ? ' in --description-file' : ''}.`,
    );
  }
  return raw;
}

function formatError(error) {
  if (error !== null && typeof error === 'object') {
    const status = typeof error.status === 'number' ? error.status : undefined;
    const body = error.body !== null && typeof error.body === 'object' ? error.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    const bodyCode =
      body !== undefined && typeof body.error === 'string' && body.error.trim() !== ''
        ? body.error.trim()
        : undefined;
    const coded = bodyCode !== undefined ? `[${bodyCode}] ${message}` : message;
    return sanitizeTerminal(status !== undefined ? `${coded} (status ${status})` : coded);
  }
  return sanitizeTerminal(error);
}

function agentLine(agent) {
  const parts = [
    `displayName=${sanitizeTerminal(agent.displayName ?? agent.id)}`,
    `installed=${agent.installed ? 'yes' : 'no'}`,
    `signedIn=${agent.signedIn ? 'yes' : 'no'}`,
    `authSource=${sanitizeTerminal(agent.authSource ?? 'none')}`,
    `canDelegate=${agent.canDelegate ? 'yes' : 'no'}`,
  ];
  if (typeof agent.version === 'string' && agent.version !== '') {
    parts.push(`version=${sanitizeTerminal(agent.version)}`);
  }
  if (typeof agent.binaryPath === 'string' && agent.binaryPath !== '') {
    parts.push(`binary=${sanitizeTerminal(agent.binaryPath)}`);
  }
  return `  ${sanitizeTerminal(agent.id)}: ${parts.join(' ')}`;
}

function printAgentsHuman(report) {
  const where = [report.hostname, report.platform, report.arch]
    .filter(Boolean)
    .map((part) => sanitizeTerminal(part))
    .join('/');
  console.log(
    `Detected coding agents${where === '' ? '' : ` on ${where}`} at ${sanitizeTerminal(report.detectedAt)}:`,
  );
  const agents = Array.isArray(report.agents) ? report.agents : [];
  if (agents.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const agent of agents) {
    console.log(agentLine(agent));
  }
}

function printHeartbeatTickHuman(summary, report) {
  const result =
    summary.heartbeatResult !== null && typeof summary.heartbeatResult === 'object'
      ? summary.heartbeatResult
      : undefined;
  if (summary.heartbeatOk) {
    console.log(
      `Heartbeat ok at ${sanitizeTerminal(result?.serverTime ?? summary.finishedAt)}`.trimEnd(),
    );
  } else {
    console.log(
      `Heartbeat failed at ${sanitizeTerminal(summary.finishedAt)}: ${sanitizeTerminal(summary.error ?? 'unknown error')}`,
    );
  }
  if (summary.attemptedCount > 0 || summary.failedCount > 0) {
    console.log(
      `Lease renewals: ${sanitizeTerminal(summary.renewedCount)} renewed, ${sanitizeTerminal(summary.failedCount)} failed`,
    );
    for (const failure of summary.failedTasks ?? []) {
      console.log(
        `  failed ${sanitizeTerminal(failure.projectId)}:${sanitizeTerminal(failure.taskId)}: ${sanitizeTerminal(failure.error)}`,
      );
    }
  }
  if (report !== undefined) {
    if (result?.node !== undefined) {
      printAgentsHuman({ ...report, agents: result.node.agents ?? report.agents });
    } else {
      printAgentsHuman(report);
    }
  }
}

function detectReport(kernel) {
  const report = kernel.detectLocalAgents();
  if (typeof kernel.assertNoSecretsInReport === 'function') {
    kernel.assertNoSecretsInReport(report);
  }
  return report;
}

function pickDefaultAgentId(report) {
  const agents = Array.isArray(report?.agents) ? report.agents : [];
  const delegable = agents.find((agent) => agent.canDelegate === true);
  if (delegable !== undefined) {
    return delegable.id;
  }
  const installed = agents.find((agent) => agent.installed === true);
  return installed?.id;
}

function printNodesHuman(nodes) {
  console.log(`Nodes (${nodes.length}):`);
  if (nodes.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const node of nodes) {
    console.log(
      `  ${sanitizeTerminal(node.nodeName ?? node.name ?? 'unknown-node')} ` +
        `(${sanitizeTerminal(node.nodeId ?? node.id)}) role=${sanitizeTerminal(node.role)}`,
    );
    if (node.capacity !== undefined && node.capacity !== null) {
      const capacity = node.capacity;
      const pools = Array.isArray(capacity.pools)
        ? capacity.pools
            .map(
              (pool) =>
                `${sanitizeTerminal(pool.pool)} ${sanitizeTerminal(pool.active)}/${sanitizeTerminal(pool.size)} active, ${sanitizeTerminal(pool.waiting)} waiting`,
            )
            .join('; ')
        : '';
      console.log(
        `    capacity: cpu=${sanitizeTerminal(capacity.cpuCount)} load1m=${sanitizeTerminal(capacity.loadAvg1m)} ` +
          `activeSlots=${sanitizeTerminal(capacity.activeSlots)} waiting=${sanitizeTerminal(capacity.waitingJobs)} ` +
          `quiesced=${capacity.quiesced ? 'yes' : 'no'}${pools === '' ? '' : ` pools=[${pools}]`}`,
      );
    }
    const agents = Array.isArray(node.agents) ? node.agents : [];
    if (agents.length === 0) {
      console.log('    agents: (none advertised)');
    } else {
      for (const agent of agents) {
        console.log(
          `    ${sanitizeTerminal(agent.id)}: ${sanitizeTerminal(agent.displayName ?? agent.id)} ` +
            `(installed=${agent.installed ? 'yes' : 'no'}, signedIn=${agent.signedIn ? 'yes' : 'no'})`,
        );
      }
    }
  }
}

function printOverviewHuman(overview) {
  const generatedAt = sanitizeTerminal(overview?.generatedAt ?? '');
  console.log(`Team overview at ${generatedAt}`.trimEnd());
  const nodes = overview?.nodes ?? {};
  const items = Array.isArray(nodes.items) ? nodes.items : [];
  console.log(
    `Nodes: ${sanitizeTerminal(nodes.total ?? items.length)} total, ${sanitizeTerminal(nodes.online ?? 0)} online, ${sanitizeTerminal(nodes.stale ?? 0)} stale`,
  );
  if (items.length === 0) {
    console.log('  (none)');
  } else {
    for (const node of items) {
      const label = sanitizeTerminal(node.label ?? node.nodeName ?? node.name ?? 'unknown-node');
      const hostname = sanitizeTerminal(node.hostname ?? '');
      console.log(
        `  ${label}${hostname !== '' && hostname !== label ? ` (${hostname})` : ''} ` +
          `(${sanitizeTerminal(node.nodeId ?? node.id)}) role=${sanitizeTerminal(node.role)} ` +
          `agents=${sanitizeTerminal(node.agentsCount ?? 0)} stale=${node.stale ? 'true' : 'false'} ` +
          `lastSeenAt=${sanitizeTerminal(node.lastSeenAt ?? '')}`.trimEnd(),
      );
      if (node.capacity !== undefined && node.capacity !== null) {
        const capacity = node.capacity;
        const pools = Array.isArray(capacity.pools)
          ? capacity.pools
              .map(
                (pool) =>
                  `${sanitizeTerminal(pool.pool)} ${sanitizeTerminal(pool.active)}/${sanitizeTerminal(pool.size)} active, ${sanitizeTerminal(pool.waiting)} waiting`,
              )
              .join('; ')
          : '';
        console.log(
          `    capacity: cpu=${sanitizeTerminal(capacity.cpuCount)} load1m=${sanitizeTerminal(capacity.loadAvg1m)} ` +
            `activeSlots=${sanitizeTerminal(capacity.activeSlots)} waiting=${sanitizeTerminal(capacity.waitingJobs)} ` +
            `quiesced=${capacity.quiesced ? 'yes' : 'no'}${pools === '' ? '' : ` pools=[${pools}]`}`,
        );
      }
    }
  }
  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  console.log(`Projects (${projects.length}):`);
  if (projects.length === 0) {
    console.log('  (none)');
  } else {
    for (const project of projects) {
      console.log(
        `  ${sanitizeTerminal(project.projectId ?? project.id)} (${sanitizeTerminal(project.name ?? '')}): ` +
          `open=${sanitizeTerminal(project.open ?? 0)} claimed=${sanitizeTerminal(project.claimed ?? 0)} ` +
          `expiredLeases=${sanitizeTerminal(project.expiredLeases ?? 0)} completed=${sanitizeTerminal(project.completed ?? 0)} ` +
          `failed=${sanitizeTerminal(project.failed ?? 0)} activeFileClaims=${sanitizeTerminal(project.activeFileClaims ?? 0)} ` +
          `claimedFiles=${sanitizeTerminal(project.claimedFilesCount ?? 0)} openProposals=${sanitizeTerminal(project.openProposals ?? 0)} ` +
          `latestSeq=${sanitizeTerminal(project.latestEventSeq ?? project.latestSeq ?? project.seq ?? 0)}`,
      );
    }
  }
  const totals = overview?.totals ?? {};
  console.log(
    `Totals: open=${sanitizeTerminal(totals.open ?? 0)} claimed=${sanitizeTerminal(totals.claimed ?? 0)} ` +
      `expiredLeases=${sanitizeTerminal(totals.expiredLeases ?? 0)} completed=${sanitizeTerminal(totals.completed ?? 0)} ` +
      `failed=${sanitizeTerminal(totals.failed ?? 0)} activeFileClaims=${sanitizeTerminal(totals.activeFileClaims ?? 0)}`,
  );
}

function printTasksHuman(tasks, project) {
  console.log(`Tasks on ${sanitizeTerminal(project)} (${tasks.length}):`);
  if (tasks.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const task of tasks) {
    const caps = Array.isArray(task.requiredCapabilities)
      ? task.requiredCapabilities.map((entry) => sanitizeTerminal(entry)).join(',')
      : '';
    console.log(
      `  ${sanitizeTerminal(task.id)} [${sanitizeTerminal(task.status)}] ` +
        `priority=${sanitizeTerminal(task.priority ?? 0)} ` +
        `intent=${sanitizeTerminal(task.intentId ?? '-')}` +
        `${task.requiredAgent ? ` requireAgent=${sanitizeTerminal(task.requiredAgent)}` : ''}` +
        `${task.preferredAgent ? ` preferAgent=${sanitizeTerminal(task.preferredAgent)}` : ''}` +
        `${caps !== '' ? ` requires=${caps}` : ''}` +
        `${task.assignedNodeId ? ` assigned=${sanitizeTerminal(task.assignedNodeId)}` : ''}` +
        `${task.leaseExpiresAt ? ` leaseExpiresAt=${sanitizeTerminal(task.leaseExpiresAt)}` : ''}` +
        `${task.stale ? ' stale=true' : ''}` +
        ` ${sanitizeTerminal(task.title ?? '')}`,
    );
  }
}

function printTaskHuman(task, label) {
  console.log(
    `${sanitizeTerminal(label)} ${sanitizeTerminal(task.id)} [${sanitizeTerminal(task.status)}] ${sanitizeTerminal(task.title ?? '')}`,
  );
  if (task.leaseExpiresAt) {
    console.log(
      `  leaseMs: ${sanitizeTerminal(task.leaseMs ?? '')} leaseExpiresAt: ${sanitizeTerminal(task.leaseExpiresAt)} stale: ${task.stale ? 'true' : 'false'}`,
    );
  }
  if (task.resultSummary) {
    console.log(`  summary: ${sanitizeTerminal(task.resultSummary)}`);
  }
}

function parseJsonArrayFlag(name, raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError(`Invalid --${name}: expected a JSON array`);
  }
  if (!Array.isArray(parsed)) {
    throw new UsageError(`Invalid --${name}: expected a JSON array`);
  }
  return parsed;
}

function parseJsonObjectFlag(name, raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError(`Invalid --${name}: expected a JSON object`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError(`Invalid --${name}: expected a JSON object`);
  }
  return parsed;
}

function printDecisionHuman(decision, label) {
  console.log(
    `${sanitizeTerminal(label)} ${sanitizeTerminal(decision.id ?? '')} [${sanitizeTerminal(decision.status ?? '')}] outcome=${sanitizeTerminal(decision.outcomeId ?? '')} surface=${sanitizeTerminal(decision.surface ?? '')} version=${sanitizeTerminal(decision.version ?? '')}`,
  );
  if (decision.question) {
    console.log(`  question: ${sanitizeTerminal(decision.question)}`);
  }
  const contenders = Array.isArray(decision.contenders) ? decision.contenders : [];
  if (contenders.length > 0) {
    console.log(
      `  contenders: ${contenders.map((c) => sanitizeTerminal(typeof c === 'object' && c !== null ? (c.id ?? '?') : '?')).join(', ')}`,
    );
  }
}

function printEvidenceHuman(evidence, label) {
  console.log(
    `${sanitizeTerminal(label)} ${sanitizeTerminal(evidence.id ?? '')} [${sanitizeTerminal(evidence.result ?? '')}] ${sanitizeTerminal(evidence.targetType ?? '')}:${sanitizeTerminal(evidence.targetId ?? '')} ${sanitizeTerminal(evidence.uri ?? '')}`,
  );
}

function printModelHuman(model) {
  const intent = model.intent ?? null;
  console.log(
    `Model ${sanitizeTerminal(model.projectId ?? '')} -> ${sanitizeTerminal(model.modelProjectId ?? '(unmapped)')} approval=${sanitizeTerminal(model.approvalStatus ?? 'none')}`,
  );
  if (intent !== null) {
    console.log(
      `  intent v${sanitizeTerminal(intent.version)} actor=${sanitizeTerminal(intent.actorId ?? '')} (${sanitizeTerminal(intent.approvalStatus ?? '')})`,
    );
    console.log(`  purpose: ${sanitizeTerminal(intent.purpose ?? '')}`);
    console.log(`  end state: ${sanitizeTerminal(intent.endState ?? intent.end_state ?? '')}`);
  }
  const outcomes = Array.isArray(model.outcomes) ? model.outcomes : [];
  console.log(`  outcomes (${outcomes.length}):`);
  for (const outcome of outcomes) {
    console.log(
      `    ${sanitizeTerminal(outcome.id)} [${sanitizeTerminal(outcome.status ?? '')}] ${sanitizeTerminal(outcome.observable ?? '')}`,
    );
  }
}

function printOutcomeHuman(result) {
  const outcome = result.outcome ?? {};
  console.log(
    `Outcome ${sanitizeTerminal(outcome.id)} [${sanitizeTerminal(outcome.status ?? '')}] surface=${sanitizeTerminal(outcome.surface ?? '')}`,
  );
  console.log(`  observable: ${sanitizeTerminal(outcome.observable ?? '')}`);
  const paths = Array.isArray(outcome.codePaths) ? outcome.codePaths : [];
  if (paths.length > 0) {
    console.log(`  code: ${paths.map((p) => sanitizeTerminal(p)).join(', ')}`);
  }
  const decisions = Array.isArray(result.decisions) ? result.decisions : [];
  console.log(`  decisions (${decisions.length}):`);
  for (const decision of decisions) {
    console.log(
      `    ${sanitizeTerminal(decision.id)} [${sanitizeTerminal(decision.status ?? '')}] ${sanitizeTerminal(decision.question ?? '')}`,
    );
  }
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  console.log(`  evidence (${evidence.length})`);
}

function printMeansHuman(result) {
  const decisions = Array.isArray(result.decisions) ? result.decisions : [];
  const operating = Array.isArray(result.operatingMeans) ? result.operatingMeans : [];
  console.log(
    `Decisions / means (${decisions.length} decisions, ${operating.length} operating means):`,
  );
  for (const decision of decisions) {
    console.log(
      `  ${sanitizeTerminal(decision.id)} [${sanitizeTerminal(decision.status ?? '')}] outcome=${sanitizeTerminal(decision.outcomeId ?? '')} ${sanitizeTerminal(decision.question ?? '')}`,
    );
  }
  for (const entry of operating) {
    console.log(
      `  means ${sanitizeTerminal(entry.means_key)} (provisional): ${sanitizeTerminal(entry.message ?? '')}`,
    );
  }
}

function printTaskContextHuman(context) {
  const task = context.task ?? {};
  console.log(
    `Task ${sanitizeTerminal(task.id ?? context.taskId)} [${sanitizeTerminal(task.status ?? '')}] intent=${sanitizeTerminal(context.intentLabel ?? task.intentId ?? '-')}`,
  );
  const intent = context.parentIntent ?? context.intent ?? null;
  if (intent !== null) {
    console.log(
      `  parent intent v${sanitizeTerminal(intent.version)} approval=${sanitizeTerminal(context.approvalStatus ?? intent.approvalStatus ?? '')}`,
    );
    console.log(`  purpose: ${sanitizeTerminal(intent.purpose ?? '')}`);
  } else {
    console.log('  parent intent: (none)');
  }
  const outcomes = Array.isArray(context.outcomes) ? context.outcomes : [];
  console.log(`  outcomes (${outcomes.length}):`);
  for (const outcome of outcomes) {
    console.log(
      `    ${sanitizeTerminal(outcome.id)} ${sanitizeTerminal(outcome.observable ?? '')}`,
    );
  }
  const decisions = Array.isArray(context.decisions) ? context.decisions : [];
  const operating = Array.isArray(context.operatingMeans) ? context.operatingMeans : [];
  console.log(`  means: ${decisions.length} decision(s), ${operating.length} operating mean(s)`);
  const evidence = Array.isArray(context.evidence) ? context.evidence : [];
  console.log(`  evidence (${evidence.length})`);
  const prs = Array.isArray(context.pullRequests) ? context.pullRequests : [];
  console.log(`  pull requests (${prs.length}):`);
  for (const url of prs) {
    console.log(`    ${sanitizeTerminal(url)}`);
  }
}

async function main() {
  const { command, values, booleans } = parseArgs(process.argv.slice(2));
  if (command === '__help') {
    console.log(USAGE);
    return;
  }
  const kernel = await loadKernel();
  const asJson = booleans.has('json');

  if (command === 'agents') {
    const report = detectReport(kernel);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printAgentsHuman(report);
    }
    return;
  }

  const { client } = makeClient(kernel, values);

  if (command === 'heartbeat') {
    const renewTasks =
      values['renew-tasks'] !== undefined ? parseRenewTasksFlag(values['renew-tasks']) : undefined;
    const intervalMs = parseIntervalMsFlag(values);
    if (renewTasks === undefined && intervalMs === undefined) {
      // Default one-shot heartbeat, unchanged.
      const report = detectReport(kernel);
      const capacity = booleans.has('with-capacity')
        ? kernel.readMachineCapacitySnapshot({
            ...(typeof values['lock-root'] === 'string' && values['lock-root'].trim() !== ''
              ? { lockRoot: path.resolve(expandHome(values['lock-root'].trim())) }
              : {}),
          })
        : undefined;
      const capabilities = values.cap !== undefined ? parseCommaList('cap', values.cap) : undefined;
      const heartbeatOptions = {
        ...(capacity !== undefined ? { capacity } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
      };
      const result =
        capacity !== undefined || capabilities !== undefined
          ? await client.heartbeat(report.agents, heartbeatOptions)
          : await client.heartbeat(report.agents);
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Heartbeat ok at ${sanitizeTerminal(result.serverTime ?? '')}`.trimEnd());
        if (result.node !== undefined) {
          printAgentsHuman({ ...report, agents: result.node.agents ?? report.agents });
        } else {
          printAgentsHuman(report);
        }
      }
      return;
    }
    if (
      typeof kernel.runHeartbeatTick !== 'function' ||
      typeof kernel.createHeartbeatLoop !== 'function'
    ) {
      throw new Error(
        'The built kernel does not expose the LAN heartbeat loop helpers. ' +
          'Build the kernel first: pnpm --filter @intentmeans/kernel build',
      );
    }
    const capabilities = values.cap !== undefined ? parseCommaList('cap', values.cap) : undefined;
    const readCapacity = () =>
      kernel.readMachineCapacitySnapshot({
        ...(typeof values['lock-root'] === 'string' && values['lock-root'].trim() !== ''
          ? { lockRoot: path.resolve(expandHome(values['lock-root'].trim())) }
          : {}),
      });
    // Extra deps spread last so callers can override the per-tick agent
    // factory (the one-shot path reuses its already-detected report).
    const makeHeartbeatDeps = (extra = {}) => ({
      client,
      agents: () => detectReport(kernel).agents,
      ...(booleans.has('with-capacity') ? { getCapacity: readCapacity } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(renewTasks !== undefined ? { activeTasks: renewTasks } : {}),
      ...extra,
    });
    if (intervalMs === undefined) {
      const report = detectReport(kernel);
      const summary = await kernel.runHeartbeatTick(makeHeartbeatDeps({ agents: report.agents }));
      if (asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        printHeartbeatTickHuman(summary, report);
      }
      if (!summary.heartbeatOk || summary.failedCount > 0) {
        process.exitCode = 1;
      }
      return;
    }
    const controller = new AbortController();
    const onInterrupt = () => controller.abort();
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onInterrupt);
    try {
      const loop = kernel.createHeartbeatLoop(
        makeHeartbeatDeps({
          intervalMs,
          signal: controller.signal,
          onTick: (summary) => {
            if (asJson) {
              console.log(JSON.stringify(summary));
            } else {
              printHeartbeatTickHuman(summary);
            }
          },
        }),
      );
      const result = await loop;
      if (result.stoppedByMaxConsecutiveFailures) {
        process.exitCode = 1;
        if (!asJson) {
          console.error('Error: Heartbeat loop stopped after repeated heartbeat failures');
        }
      } else if (!asJson) {
        console.log(`Heartbeat loop stopped after ${result.ticks} tick(s)`);
      }
    } finally {
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onInterrupt);
    }
    return;
  }

  if (command === 'nodes') {
    const nodes = await client.listNodes();
    if (asJson) {
      console.log(JSON.stringify({ nodes }, null, 2));
    } else {
      printNodesHuman(nodes);
    }
    return;
  }

  if (command === 'projects') {
    const projects = await client.listProjects();
    if (asJson) {
      console.log(JSON.stringify({ projects }, null, 2));
    } else {
      console.log(`Projects (${projects.length}):`);
      if (projects.length === 0) {
        console.log('  (none)');
      } else {
        for (const project of projects) {
          console.log(
            `  ${sanitizeTerminal(project.id)} (${sanitizeTerminal(project.name)}) latestSeq=${sanitizeTerminal(project.latestSeq ?? project.seq ?? 0)}`,
          );
        }
      }
    }
    return;
  }

  if (command === 'overview') {
    let overview;
    if (typeof client.getTeamOverview === 'function') {
      overview = await client.getTeamOverview();
    } else {
      const result = await client.request('/api/team/overview');
      overview = result?.overview ?? result;
    }
    if (asJson) {
      console.log(JSON.stringify({ ...overview, overview }, null, 2));
    } else {
      printOverviewHuman(overview);
    }
    return;
  }

  if (command === 'claim') {
    const project = requireValue(values, 'project');
    const branch = requireValue(values, 'branch');
    const files = parseCommaList('files', requireValue(values, 'files'));
    let agentId = values.agent;
    if (agentId === undefined || agentId === '') {
      try {
        agentId = pickDefaultAgentId(detectReport(kernel));
      } catch {
        agentId = undefined;
      }
    }
    const claim = await client.claim(project, {
      branch,
      files,
      ...(typeof values.worktree === 'string' && values.worktree !== ''
        ? { worktree: values.worktree }
        : {}),
      ...(typeof agentId === 'string' && agentId !== '' ? { agentId } : {}),
      ...(values.ttl !== undefined ? { ttlMs: parsePositiveInteger('ttl-ms', values.ttl) } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...claim, claim }, null, 2));
    } else {
      console.log(
        `Claimed files on ${sanitizeTerminal(project)} branch ${sanitizeTerminal(branch)}:`,
      );
      console.log(`  claim: ${sanitizeTerminal(claim.id)}`);
      console.log(`  agent: ${sanitizeTerminal(claim.agentId ?? agentId ?? '')}`.trimEnd());
      console.log(`  files: ${claim.files.map((file) => sanitizeTerminal(file)).join(', ')}`);
      console.log(`  version: ${sanitizeTerminal(claim.version)}`);
      console.log(`  expires: ${sanitizeTerminal(claim.expiresAt)}`);
    }
    return;
  }

  if (command === 'release') {
    const project = requireValue(values, 'project');
    const claimId = requireValue(values, 'claim');
    const version = parseNonNegativeInteger('version', requireValue(values, 'version'));
    const claim = await client.releaseClaim(project, claimId, version);
    if (asJson) {
      console.log(JSON.stringify({ ...claim, claim }, null, 2));
    } else {
      console.log(
        `Released claim ${sanitizeTerminal(claim.id)} on ${sanitizeTerminal(project)} (status ${sanitizeTerminal(claim.status)}, version ${sanitizeTerminal(claim.version)})`,
      );
    }
    return;
  }

  if (command === 'publish') {
    const project = requireValue(values, 'project');
    const kind = requireValue(values, 'kind');
    const summary = requireValue(values, 'summary');
    const event = await client.publishUpdate(project, {
      kind,
      summary,
      ...(values.files !== undefined ? { paths: parseCommaList('files', values.files) } : {}),
      ...(values.symbols !== undefined
        ? { symbols: parseCommaList('symbols', values.symbols) }
        : {}),
      ...(values.agent !== undefined ? { agentId: values.agent } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...event, event, update: event }, null, 2));
    } else {
      console.log(
        `Published #${sanitizeTerminal(event.seq)} [${sanitizeTerminal(kind)}] on ${sanitizeTerminal(project)}: ${sanitizeTerminal(event.summary ?? summary)}`,
      );
    }
    return;
  }

  if (command === 'poll') {
    const project = requireValue(values, 'project');
    const config = loadConfig(values);
    const agentName = values.agent ?? config.nodeId ?? 'agent';
    const scope = cursorScopeKey(project, {
      command: 'poll',
      taskIds: values.task,
      kinds: values.kind,
      excludeSelf: booleans.has('exclude-self'),
      excludeNodeId: values['exclude-node'],
      excludeAgent: values['exclude-agent'],
    });
    const statePath = values['cursor-state']
      ? path.resolve(expandHome(String(values['cursor-state'])))
      : cursorStatePath(
          resolveConfigDir(config.configPath),
          config.nodeId ?? 'node',
          agentName,
          scope,
        );
    const state = readCursorState(statePath) ?? {};
    const explicitSince =
      values.since !== undefined ? parseNonNegativeInteger('since', values.since) : undefined;
    const savedSince = getSavedCursor(state);
    const full = booleans.has('full');
    const sinceSeq = explicitSince ?? (full ? 0 : (savedSince ?? 0));
    const waitMs =
      values['wait-ms'] !== undefined
        ? parseNonNegativeInteger('wait-ms', values['wait-ms'])
        : undefined;
    const limit =
      values.limit !== undefined ? parseNonNegativeInteger('limit', values.limit) : undefined;
    const result = await client.pollEvents(project, {
      sinceSeq,
      ...(waitMs !== undefined ? { waitMs } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(values.task !== undefined ? { taskId: parseCommaList('task', values.task) } : {}),
      ...(values.kind !== undefined ? { kind: parseCommaList('kind', values.kind) } : {}),
      ...(values['exclude-node'] !== undefined
        ? { excludeNodeId: parseCommaList('exclude-node', values['exclude-node']) }
        : {}),
      ...(values['exclude-agent'] !== undefined
        ? { excludeAgent: parseCommaList('exclude-agent', values['exclude-agent']) }
        : {}),
      ...(booleans.has('exclude-self') ? { excludeSelf: true, selfAgent: agentName } : {}),
    });
    const nextSince =
      typeof result.nextSince === 'number'
        ? result.nextSince
        : typeof result.cursor === 'number'
          ? result.cursor
          : result.latestSeq;
    const output = {
      ...result,
      cursorState: { path: statePath, savedSinceSeq: savedSince, usedSinceSeq: sinceSeq, full },
    };
    await deliverAndAdvanceCursor({
      statePath,
      state,
      nextSinceSeq: nextSince,
      deliver: async () => {
        if (asJson) {
          console.log(JSON.stringify(output, null, 2));
        } else {
          console.log(
            `Project ${sanitizeTerminal(project)}: ${result.events.length} event(s) since ${sanitizeTerminal(sinceSeq)}, cursor=${sanitizeTerminal(nextSince)}, latestSeq=${sanitizeTerminal(result.latestSeq)}`,
          );
          if (result.events.length === 0) {
            console.log('  (none)');
          } else {
            for (const event of result.events) {
              const kindLabel = sanitizeTerminal(event.kind ?? event.type ?? 'update');
              // Trusted server-stamped fields come FIRST (seq, type, role,
              // nodeId) and every interpolated string is sanitized, so a
              // worker-controlled kind/summary cannot forge a new terminal
              // line or disguise the origin of an event in poll output.
              const typeLabel = sanitizeTerminal(event.type ?? 'unknown');
              const roleLabel = sanitizeTerminal(event.role ?? 'unknown');
              const nodeLabel = sanitizeTerminal(event.nodeId ?? 'unknown');
              console.log(
                `#${sanitizeTerminal(event.seq)} type=${typeLabel} role=${roleLabel} nodeId=${nodeLabel} [kind=${kindLabel}] ${sanitizeTerminal(event.summary ?? '')}`.trimEnd(),
              );
            }
          }
        }
      },
    });
    return;
  }

  if (command === 'inbox') {
    const project = requireValue(values, 'project');
    const config = loadConfig(values);
    const agentName = values.agent ?? config.nodeId ?? 'agent';
    const scope = cursorScopeKey(project, {
      command: 'inbox',
      taskIds: values.task,
      kinds: values.kind,
      excludeSelf: booleans.has('exclude-self'),
      excludeNodeId: values['exclude-node'],
      excludeAgent: values['exclude-agent'],
    });
    const statePath = values['cursor-state']
      ? path.resolve(expandHome(String(values['cursor-state'])))
      : cursorStatePath(
          resolveConfigDir(config.configPath),
          config.nodeId ?? 'node',
          agentName,
          scope,
        );
    const state = readCursorState(statePath) ?? {};
    const explicitSince =
      values.since !== undefined ? parseNonNegativeInteger('since', values.since) : undefined;
    const savedSince = getSavedCursor(state);
    const full = booleans.has('full');
    const sinceSeq = explicitSince ?? (full ? 0 : (savedSince ?? 0));
    const waitMs =
      values['wait-ms'] !== undefined
        ? parseNonNegativeInteger('wait-ms', values['wait-ms'])
        : 20000;
    const limit = values.limit !== undefined ? parseNonNegativeInteger('limit', values.limit) : 200;
    const taskIds =
      values.task !== undefined ? parseCommaList('task', values.task).slice(0, 16) : undefined;
    const kinds =
      values.kind !== undefined
        ? parseCommaList('kind', values.kind)
        : ['directive', 'progress', 'handoff', 'task_lifecycle', 'update'];
    const result = await client.pollEvents(project, {
      sinceSeq,
      waitMs,
      limit,
      ...(taskIds && taskIds.length > 0 ? { taskId: taskIds } : {}),
      kind: kinds,
      ...(values['exclude-node'] !== undefined
        ? { excludeNodeId: parseCommaList('exclude-node', values['exclude-node']) }
        : {}),
      ...(values['exclude-agent'] !== undefined
        ? { excludeAgent: parseCommaList('exclude-agent', values['exclude-agent']) }
        : {}),
      ...(booleans.has('exclude-self') ? { excludeSelf: true, selfAgent: agentName } : {}),
    });
    const nextSince =
      typeof result.nextSince === 'number'
        ? result.nextSince
        : typeof result.cursor === 'number'
          ? result.cursor
          : result.latestSeq;
    const output = {
      ...result,
      cursorState: { path: statePath, savedSinceSeq: savedSince, usedSinceSeq: sinceSeq, full },
      filter: { taskIds: taskIds ?? null, kinds },
    };
    await deliverAndAdvanceCursor({
      statePath,
      state,
      nextSinceSeq: nextSince,
      deliver: async () => {
        if (asJson) {
          console.log(JSON.stringify(output, null, 2));
        } else {
          console.log(
            `Inbox ${sanitizeTerminal(project)}: ${result.events.length} event(s) since ${sanitizeTerminal(sinceSeq)}, cursor=${sanitizeTerminal(nextSince)}, latestSeq=${sanitizeTerminal(result.latestSeq)}`,
          );
          for (const event of result.events) {
            const typeLabel = sanitizeTerminal(event.type ?? 'unknown');
            const roleLabel = sanitizeTerminal(event.role ?? 'unknown');
            const nodeLabel = sanitizeTerminal(event.nodeId ?? 'unknown');
            console.log(
              `#${sanitizeTerminal(event.seq)} type=${typeLabel} role=${roleLabel} nodeId=${nodeLabel} ${sanitizeTerminal(event.summary ?? '')}`.trimEnd(),
            );
          }
        }
      },
    });
    return;
  }

  if (command === 'watch') {
    const project = requireValue(values, 'project');
    const config = loadConfig(values);
    const agentName = values.agent ?? config.nodeId ?? 'agent';
    const scope = cursorScopeKey(project, {
      command: 'watch',
      taskIds: values.task,
      kinds: values.kind,
      excludeSelf: booleans.has('exclude-self'),
      excludeNodeId: values['exclude-node'],
      excludeAgent: values['exclude-agent'],
    });
    const statePath = values['cursor-state']
      ? path.resolve(expandHome(String(values['cursor-state'])))
      : cursorStatePath(
          resolveConfigDir(config.configPath),
          config.nodeId ?? 'node',
          agentName,
          scope,
        );
    let state = readCursorState(statePath) ?? {};
    const saved = getSavedCursor(state);
    const explicitSince =
      values.since !== undefined ? parseNonNegativeInteger('since', values.since) : undefined;
    const full = booleans.has('full');
    let sinceSeq = explicitSince ?? (full ? 0 : (saved ?? 0));
    const waitMs =
      values['wait-ms'] !== undefined
        ? parseNonNegativeInteger('wait-ms', values['wait-ms'])
        : 20000;
    const limit = values.limit !== undefined ? parseNonNegativeInteger('limit', values.limit) : 200;
    const taskIds =
      values.task !== undefined ? parseCommaList('task', values.task).slice(0, 16) : undefined;
    const kinds =
      values.kind !== undefined
        ? parseCommaList('kind', values.kind)
        : ['directive', 'progress', 'handoff', 'task_lifecycle', 'update'];
    const intervalMs =
      values['interval-ms'] !== undefined
        ? parseNonNegativeInteger('interval-ms', values['interval-ms'])
        : 0;
    // Single-flight lock per node+agent+project+scope so detached watchers do not duplicate.
    const lockPath = `${statePath}.lock`;
    mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      if (existsSync(lockPath)) {
        let alive = false;
        try {
          const holder = Number(readFileSync(lockPath, 'utf8').trim());
          if (Number.isInteger(holder) && holder > 0) {
            try {
              process.kill(holder, 0);
              alive = true;
            } catch {
              alive = false;
            }
          }
        } catch {}
        if (!alive) rmSync(lockPath, { force: true });
      }
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
    } catch {
      const locked = {
        projectId: project,
        locked: true,
        lockPath,
        message: 'watch already running for this scope',
      };
      if (asJson) console.log(JSON.stringify(locked));
      else console.log('watch: already running (' + lockPath + ')');
      return;
    }
    const releaseLock = () => {
      try {
        rmSync(lockPath, { force: true });
      } catch {}
    };
    process.once('exit', releaseLock);
    process.once('SIGINT', () => {
      releaseLock();
      process.exit(130);
    });
    process.once('SIGTERM', () => {
      releaseLock();
      process.exit(143);
    });
    const addressedToUs = (event) => {
      const p = event?.payload && typeof event.payload === 'object' ? event.payload : {};
      if (String(event?.type ?? '').startsWith('task_handoff')) {
        const targetAgent = p.toAgent ?? p.targetAgent ?? null;
        const targetNode = p.toNodeId ?? p.targetNodeId ?? p.targetNode ?? null;
        if (targetAgent && String(targetAgent) !== String(agentName)) return false;
        if (targetNode && config.nodeId && String(targetNode) !== String(config.nodeId))
          return false;
      }
      return true;
    };
    // Silent seed/baseline on first run for broad watches: do not replay old history.
    // Targeted task watches start from 0 so directives issued before the watch are visible.
    if (
      explicitSince === undefined &&
      saved === null &&
      !full &&
      !(taskIds && taskIds.length > 0)
    ) {
      const seed = await client.pollEvents(project, { sinceSeq: 0, waitMs: 0, limit: 1 });
      sinceSeq = typeof seed.latestSeq === 'number' ? seed.latestSeq : 0;
      state = { ...(state || {}), sinceSeq, seededAt: new Date().toISOString() };
      writeCursorState(statePath, state);
      if (!booleans.has('quiet')) {
        console.error(`watch seeded cursor for ${project} at ${sinceSeq} (silent baseline)`);
      }
    }
    // Detached watcher mode: long-poll until a relevant event arrives, then print and exit.
    // --interval-ms > 0 keeps watching (streaming). Default is one-shot wake.
    while (true) {
      let result;
      try {
        result = await client.pollEvents(project, {
          sinceSeq,
          waitMs,
          limit,
          ...(taskIds && taskIds.length > 0 ? { taskId: taskIds } : {}),
          kind: kinds,
          ...(values['exclude-node'] !== undefined
            ? { excludeNodeId: parseCommaList('exclude-node', values['exclude-node']) }
            : {}),
          ...(values['exclude-agent'] !== undefined
            ? { excludeAgent: parseCommaList('exclude-agent', values['exclude-agent']) }
            : {}),
          ...(booleans.has('exclude-self') ? { excludeSelf: true, selfAgent: agentName } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // stop on auth errors; back off on transient
        if (/\b(401|403)\b/.test(msg) || /UNAUTHORIZED|FORBIDDEN/i.test(msg)) {
          throw err;
        }
        if (!booleans.has('quiet')) console.error(`watch transient error, backing off: ${msg}`);
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      const nextSince =
        typeof result.nextSince === 'number'
          ? result.nextSince
          : typeof result.cursor === 'number'
            ? result.cursor
            : result.latestSeq;
      const relevantEvents = (result.events ?? []).filter(addressedToUs);
      const hadEvents = relevantEvents.length > 0;
      // Persist cursor only after delivery.
      await deliverAndAdvanceCursor({
        statePath,
        state,
        nextSinceSeq: nextSince,
        deliver: async () => {
          if (hadEvents || !booleans.has('quiet')) {
            const output = {
              ...result,
              events: relevantEvents,
              cursorState: { path: statePath, usedSinceSeq: sinceSeq, nextSince },
            };
            if (asJson) console.log(JSON.stringify(output));
            else {
              if (hadEvents) {
                console.log(
                  `WATCH ${sanitizeTerminal(project)}: ${relevantEvents.length} event(s) cursor=${sanitizeTerminal(nextSince)}`,
                );
                for (const event of relevantEvents) {
                  console.log(
                    `#${sanitizeTerminal(event.seq)} type=${sanitizeTerminal(event.type ?? 'unknown')} nodeId=${sanitizeTerminal(event.nodeId ?? 'unknown')} ${sanitizeTerminal(event.summary ?? '')}`.trimEnd(),
                  );
                }
              }
            }
          }
        },
      });
      state = readCursorState(statePath) ?? state;
      sinceSeq = nextSince;
      if (hadEvents) {
        if (intervalMs <= 0) return; // one-shot wake
        // continue streaming
      }
      if (intervalMs > 0) {
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      // if one-shot and no events, loop (long poll already waited server-side)
    }
  }

  if (command === 'propose-intent') {
    const project = requireValue(values, 'project');
    const title = requireValue(values, 'title');
    const rationale = requireValue(values, 'rationale');
    const proposal = await client.proposeIntent(project, {
      title,
      rationale,
      content: rationale,
      ...(values.agent !== undefined ? { agentId: values.agent } : {}),
      ...(values['proposal-kind'] !== undefined ? { proposalKind: values['proposal-kind'] } : {}),
      ...(values['target-decision'] !== undefined
        ? { targetDecisionId: values['target-decision'] }
        : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...proposal, proposal }, null, 2));
    } else {
      console.log(
        `Proposal ${sanitizeTerminal(proposal.id)} on ${sanitizeTerminal(project)} is ${sanitizeTerminal(proposal.status)}: ${sanitizeTerminal(proposal.title ?? title)}`,
      );
    }
    return;
  }

  if (command === 'tasks') {
    const project = requireValue(values, 'project');
    if (
      booleans.has('unlinked') &&
      values.intent !== undefined &&
      String(values.intent).trim() !== ''
    ) {
      throw new UsageError(
        'tasks --intent <id> and --unlinked cannot be combined: --intent selects tasks linked to one intent, while --unlinked selects tasks with no intent',
      );
    }
    const config = loadConfig(values);
    const agentName = values.agent ?? config.nodeId ?? 'agent';
    const options = {
      ...(values.status !== undefined ? { status: values.status } : {}),
      ...(values.intent !== undefined && String(values.intent).trim() !== ''
        ? { intentId: String(values.intent).trim() }
        : {}),
      ...(values.minPriority !== undefined
        ? { minPriority: parseInteger('min-priority', values.minPriority) }
        : {}),
      ...(values.cap !== undefined ? { capabilities: parseCommaList('cap', values.cap) } : {}),
      ...(values.agent !== undefined ? { agentId: values.agent } : {}),
      ...(booleans.has('stale') ? { stale: true } : {}),
      ...(booleans.has('unlinked') ? { unlinked: true } : {}),
      ...(booleans.has('stalled') ? { stalled: true } : {}),
      ...(booleans.has('unacked') ? { unacked: true } : {}),
      ...(values['no-progress-ms'] !== undefined
        ? { noProgressMs: parsePositiveInteger('no-progress-ms', values['no-progress-ms']) }
        : {}),
      ...(values['unacked-ms'] !== undefined
        ? { unackedMs: parsePositiveInteger('unacked-ms', values['unacked-ms']) }
        : {}),
    };
    const scope = cursorScopeKey(project, {
      command: 'tasks',
      taskIds: undefined,
      kinds:
        values.status ??
        (booleans.has('suitable') ? 'suitable' : booleans.has('ranked') ? 'ranked' : ''),
      excludeSelf: false,
      excludeNodeId: undefined,
      excludeAgent: undefined,
    });
    const statePath = values['cursor-state']
      ? path.resolve(expandHome(String(values['cursor-state'])))
      : cursorStatePath(
          resolveConfigDir(config.configPath),
          config.nodeId ?? 'node',
          agentName,
          `${scope}__tasks`,
        );
    const state = readCursorState(statePath) ?? {};
    const cacheKey = `tasks:${project}:${JSON.stringify(options)}:${booleans.has('suitable') ? 's' : ''}:${booleans.has('ranked') ? 'r' : ''}`;
    const savedToken = getSavedCacheToken(state, cacheKey);
    const full = booleans.has('full');
    // Build query manually to support cacheToken passthrough.
    const params = new URLSearchParams();
    if (options.status !== undefined) params.set('status', String(options.status));
    if (options.intentId !== undefined)
      params.set('intentId', options.intentId === null ? 'null' : String(options.intentId));
    if (options.minPriority !== undefined) params.set('minPriority', String(options.minPriority));
    if (booleans.has('ranked') || booleans.has('suitable')) params.set('ranked', '1');
    if (booleans.has('suitable')) params.set('suitable', '1');
    if (options.stale === true) params.set('stale', 'true');
    if (options.unlinked === true) params.set('unlinked', 'true');
    if (options.stalled === true) params.set('stalled', 'true');
    if (options.unacked === true) params.set('unacked', 'true');
    if (options.noProgressMs !== undefined)
      params.set('noProgressMs', String(options.noProgressMs));
    if (options.unackedMs !== undefined) params.set('unackedMs', String(options.unackedMs));
    if (options.capabilities)
      params.set('capabilities', parseCommaList('cap', values.cap).join(','));
    if (options.agentId) params.set('agents', String(options.agentId));
    // Backward compatible by default: existing callers always get the full list.
    // Opt in to the unchanged short-circuit with --cached.
    const useCached = booleans.has('cached') && !full;
    if (useCached && savedToken) params.set('cacheToken', savedToken);
    const result = await client.request(
      `/api/lan/projects/${encodeURIComponent(project)}/tasks${params.toString() ? `?${params.toString()}` : ''}`,
    );
    const nextToken =
      typeof result?.cacheToken === 'string'
        ? result.cacheToken
        : typeof result?.revision === 'string'
          ? result.revision
          : null;
    const nextState = nextToken ? withSavedCacheToken(state, cacheKey, nextToken) : state;
    const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
    await deliverAndSaveState({
      statePath,
      state: nextState,
      deliver: async () => {
        if (asJson) {
          console.log(
            JSON.stringify(
              {
                ...result,
                tasks,
                projectId: project,
                cursorState: {
                  path: statePath,
                  cacheKey,
                  usedCacheToken: useCached ? savedToken : null,
                },
              },
              null,
              2,
            ),
          );
        } else if (result?.unchanged === true) {
          console.log(
            `Tasks ${sanitizeTerminal(project)}: unchanged (cacheToken ${sanitizeTerminal(String(result.cacheToken ?? ''))}). Use --full for a full read.`,
          );
        } else {
          printTasksHuman(tasks, project);
        }
      },
    });
    return;
  }

  if (command === 'task-create') {
    const project = requireValue(values, 'project');
    const title = requireValue(values, 'title');
    const description = resolveDescriptionOption(values);
    if (values.intent === undefined || values.intent.trim() === '') {
      console.error(
        'Warning: task-create omitted --intent, so this task will have intentId null. Pass --intent <intentId> to link it to a parent intent, or link it later with task-update --project <project> --task <taskId> --intent <intentId>.',
      );
    }
    const status =
      values.status !== undefined && values.status.trim() !== ''
        ? values.status.trim()
        : booleans.has('hold')
          ? 'hold'
          : booleans.has('deferred')
            ? 'deferred'
            : undefined;
    const task = await client.createTask(project, {
      title,
      ...(values.intent !== undefined ? { intentId: values.intent } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(values.priority !== undefined
        ? { priority: parseInteger('priority', values.priority) }
        : {}),
      ...(values['require-cap'] !== undefined
        ? { requiredCapabilities: parseCommaList('require-cap', values['require-cap']) }
        : {}),
      ...(values['require-agent'] !== undefined ? { requiredAgent: values['require-agent'] } : {}),
      ...(values['prefer-agent'] !== undefined ? { preferredAgent: values['prefer-agent'] } : {}),
      ...(values.files !== undefined ? { filesHint: parseCommaList('files', values.files) } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, 'Created task');
    }
    return;
  }

  if (command === 'task-claim-next') {
    const project = requireValue(values, 'project');
    let agentId = values.agent;
    if (agentId === undefined || agentId === '') {
      try {
        agentId = pickDefaultAgentId(detectReport(kernel));
      } catch {
        agentId = undefined;
      }
    }
    const leaseMs = parseLeaseMsFlag(values);
    const result = await client.claimNextTask(project, {
      ...(typeof agentId === 'string' && agentId !== '' ? { agentId } : {}),
      ...(values.cap !== undefined ? { capabilities: parseCommaList('cap', values.cap) } : {}),
      ...(values.intent !== undefined ? { intentId: values.intent } : {}),
      ...(values.minPriority !== undefined
        ? { minPriority: parseInteger('min-priority', values.minPriority) }
        : {}),
      ...(leaseMs !== undefined ? { leaseMs } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.claimed && result.task) {
      printTaskHuman(result.task, 'Claimed task');
    } else {
      console.log(`No suitable task available on ${sanitizeTerminal(project)}`);
    }
    return;
  }

  if (command === 'task-claim') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    let agentId = values.agent;
    if (agentId === undefined || agentId === '') {
      try {
        agentId = pickDefaultAgentId(detectReport(kernel));
      } catch {
        agentId = undefined;
      }
    }
    const leaseMs = parseLeaseMsFlag(values);
    const task = await client.claimTask(project, taskId, {
      ...(typeof agentId === 'string' && agentId !== '' ? { agentId } : {}),
      ...(values.cap !== undefined ? { capabilities: parseCommaList('cap', values.cap) } : {}),
      ...(leaseMs !== undefined ? { leaseMs } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, 'Claimed task');
    }
    return;
  }

  if (command === 'task-update') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const description = resolveDescriptionOption(values);
    const intent =
      values.intent !== undefined && values.intent.trim() !== '' ? values.intent : undefined;
    const status =
      values.status !== undefined && values.status.trim() !== '' ? values.status.trim() : undefined;
    if (intent === undefined && description === undefined && status === undefined) {
      throw new UsageError(
        'Missing required option: --intent <intentId>, --status <status>, or --description <d> / --description-file <path>',
      );
    }
    let expectedVersion;
    if (values.version !== undefined) {
      expectedVersion = parsePositiveInteger('expected-version', values.version);
    } else {
      const context = await client.getTaskContext(project, taskId, { full: true });
      const taskRecord =
        context.task !== null && typeof context.task === 'object' ? context.task : context;
      expectedVersion = taskRecord.version;
      if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
        throw new Error('Could not read the current task version; pass --expected-version <n>');
      }
    }
    const task = await client.updateTask(project, taskId, {
      ...(intent !== undefined ? { intentId: intent } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(description !== undefined ? { description } : {}),
      expectedVersion,
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, 'Updated task');
      if (intent !== undefined) {
        console.log(`  intentId: ${sanitizeTerminal(task.intentId ?? '')}`);
      }
      if (status !== undefined) {
        console.log(`  status: ${sanitizeTerminal(task.status ?? status)}`);
      }
      if (description !== undefined) {
        console.log(`  description: ${sanitizeTerminal(task.description ?? description)}`);
      }
    }
    return;
  }

  if (command === 'task-defer' || command === 'task-hold') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const targetStatus = command === 'task-hold' || booleans.has('hold') ? 'hold' : 'deferred';
    const reason = resolveTextFileOption(values, {
      inlineKey: 'reason',
      inlineFlag: 'reason',
      fileFlag: 'reason-file',
      label: 'reason',
      maxLength: MAX_TASK_SUMMARY_LENGTH,
    });
    let expectedVersion;
    if (values.version !== undefined) {
      expectedVersion = parsePositiveInteger('expected-version', values.version);
    } else {
      const context = await client.getTaskContext(project, taskId, { full: true });
      const taskRecord =
        context.task !== null && typeof context.task === 'object' ? context.task : context;
      expectedVersion = taskRecord.version;
      if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
        throw new Error('Could not read the current task version; pass --expected-version <n>');
      }
    }
    const task = await client.updateTask(project, taskId, {
      status: targetStatus,
      ...(reason !== undefined ? { resultSummary: reason } : {}),
      expectedVersion,
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, targetStatus === 'hold' ? 'Held task' : 'Deferred task');
    }
    return;
  }

  if (command === 'task-complete') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const summary = resolveTextFileOption(values, {
      inlineKey: 'summary',
      inlineFlag: 'summary',
      fileFlag: 'summary-file',
      label: 'summary',
      maxLength: MAX_TASK_SUMMARY_LENGTH,
    });
    const task = await client.completeTask(project, taskId, {
      ...(summary !== undefined ? { summary, resultSummary: summary } : {}),
      ...(booleans.has('failed') ? { status: 'failed' } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, booleans.has('failed') ? 'Failed task' : 'Completed task');
    }
    return;
  }

  if (command === 'task-release') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const reason = resolveTextFileOption(values, {
      inlineKey: 'reason',
      inlineFlag: 'reason',
      fileFlag: 'reason-file',
      label: 'reason',
      maxLength: MAX_TASK_SUMMARY_LENGTH,
    });
    const task = await client.releaseTask(project, taskId, {
      ...(reason !== undefined ? { reason } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, 'Released task');
    }
    return;
  }

  if (command === 'task-renew') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const leaseMs = parseLeaseMsFlag(values);
    const task = await client.renewTask(project, taskId, {
      ...(leaseMs !== undefined ? { leaseMs } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, 'Renewed task');
    }
    return;
  }

  if (command === 'task-reclaim') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const release = booleans.has('release');
    let agentId = values.agent;
    if (!release && (agentId === undefined || agentId === '')) {
      try {
        agentId = pickDefaultAgentId(detectReport(kernel));
      } catch {
        agentId = undefined;
      }
    }
    const leaseMs = parseLeaseMsFlag(values);
    const task = await client.reclaimTask(project, taskId, {
      ...(release ? { release: true } : {}),
      ...(typeof agentId === 'string' && agentId !== '' ? { agentId } : {}),
      ...(leaseMs !== undefined ? { leaseMs } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...task, task }, null, 2));
    } else {
      printTaskHuman(task, release ? 'Released stale task' : 'Reclaimed task');
    }
    return;
  }

  if (command === 'model') {
    const project = requireValue(values, 'project');
    const result = await client.getModel(project);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printModelHuman(result);
    }
    return;
  }

  if (command === 'outcome') {
    const project = requireValue(values, 'project');
    const outcomeId = requireValue(values, 'outcome');
    const result = await client.getModelOutcome(project, outcomeId);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printOutcomeHuman(result);
    }
    return;
  }

  if (command === 'means') {
    const project = requireValue(values, 'project');
    const result = await client.getModelMeans(project);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printMeansHuman(result);
    }
    return;
  }

  if (command === 'evidence') {
    const project = requireValue(values, 'project');
    const result = await client.getModelEvidence(project, {
      ...(values['target-type'] !== undefined ? { targetType: values['target-type'] } : {}),
      ...(values['target-id'] !== undefined ? { targetId: values['target-id'] } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const rows = Array.isArray(result.evidence) ? result.evidence : [];
      console.log(`Evidence on ${sanitizeTerminal(project)} (${rows.length}):`);
      for (const row of rows) {
        console.log(
          `  ${sanitizeTerminal(row.id)} [${sanitizeTerminal(row.result ?? '')}] ${sanitizeTerminal(row.targetType ?? '')}:${sanitizeTerminal(row.targetId ?? '')} ${sanitizeTerminal(row.uri ?? '')}`,
        );
      }
    }
    return;
  }

  if (command === 'task-context') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const config = loadConfig(values);
    const agentName = values.agent ?? config.nodeId ?? 'agent';
    const statePath = values['cursor-state']
      ? path.resolve(expandHome(String(values['cursor-state'])))
      : cursorStatePath(
          resolveConfigDir(config.configPath),
          config.nodeId ?? 'node',
          agentName,
          `${project}__taskctx__${taskId}`,
        );
    const state = readCursorState(statePath) ?? {};
    const cacheKey = `task-context:${taskId}`;
    const savedToken = getSavedCacheToken(state, cacheKey);
    const full = booleans.has('full');
    const result = await client.getTaskContext(
      project,
      taskId,
      full ? { full: true } : { cacheToken: savedToken ?? undefined },
    );
    const nextToken =
      typeof result.cacheToken === 'string'
        ? result.cacheToken
        : typeof result.revision === 'string'
          ? result.revision
          : null;
    const nextState = nextToken ? withSavedCacheToken(state, cacheKey, nextToken) : state;
    await deliverAndSaveState({
      statePath,
      state: nextState,
      deliver: async () => {
        if (asJson) {
          console.log(
            JSON.stringify(
              {
                ...result,
                cursorState: {
                  path: statePath,
                  cacheKey,
                  usedCacheToken: full ? null : savedToken,
                  full,
                },
              },
              null,
              2,
            ),
          );
        } else {
          if (result.unchanged === true) {
            console.log(
              `Task ${sanitizeTerminal(taskId)} context unchanged (cacheToken ${sanitizeTerminal(String(result.cacheToken ?? ''))}). Use --full for a full read.`,
            );
          } else {
            printTaskContextHuman(result);
          }
        }
      },
    });
    return;
  }

  if (command === 'decision-create' || command === 'means-create') {
    const project = requireValue(values, 'project');
    const outcome = requireValue(values, 'outcome');
    const question = requireValue(values, 'question');
    const body = {
      outcomeId: outcome,
      question,
      ...(values['decision-id'] !== undefined ? { id: values['decision-id'] } : {}),
      ...(values.surface !== undefined ? { surface: values.surface } : {}),
      ...(values.status !== undefined ? { status: values.status } : {}),
      ...(values.contenders !== undefined
        ? { contenders: parseJsonArrayFlag('contenders', values.contenders) }
        : {}),
      ...(values.provisional !== undefined ? { provisionalContenderId: values.provisional } : {}),
      ...(values.constraints !== undefined
        ? { constraintIds: parseCommaList('constraints', values.constraints) }
        : {}),
      ...(values.triggers !== undefined
        ? { triggers: parseCommaList('triggers', values.triggers) }
        : {}),
      ...(values['external-ref'] !== undefined ? { externalRef: values['external-ref'] } : {}),
      ...(values['max-rounds'] !== undefined
        ? { budget: { max_rounds: parsePositiveInteger('max-rounds', values['max-rounds']) } }
        : {}),
      ...(values.task !== undefined ? { taskId: values.task } : {}),
    };
    const decision =
      typeof client.createDecision === 'function'
        ? await client.createDecision(project, body)
        : (
            await client.request(`/api/lan/projects/${encodeURIComponent(project)}/decisions`, {
              method: 'POST',
              body,
            })
          ).decision;
    if (asJson) {
      console.log(JSON.stringify({ ...decision, decision }, null, 2));
    } else {
      printDecisionHuman(decision, 'Created decision');
    }
    return;
  }

  if (command === 'decision-update' || command === 'means-update') {
    const project = requireValue(values, 'project');
    const decisionId = values['decision-id'] ?? values.decisions;
    if (decisionId === undefined || decisionId === '') {
      throw new UsageError('Missing required option: --decision');
    }
    const expectedVersion = parsePositiveInteger(
      'expected-version',
      requireValue(values, 'version'),
    );
    const body = {
      expectedVersion,
      ...(values.question !== undefined ? { question: values.question } : {}),
      ...(values.status !== undefined ? { status: values.status } : {}),
      ...(values.surface !== undefined ? { surface: values.surface } : {}),
      ...(values.contenders !== undefined
        ? { contenders: parseJsonArrayFlag('contenders', values.contenders) }
        : {}),
      ...(values.provisional !== undefined ? { provisionalContenderId: values.provisional } : {}),
      ...(values.constraints !== undefined
        ? { constraintIds: parseCommaList('constraints', values.constraints) }
        : {}),
      ...(values.triggers !== undefined
        ? { triggers: parseCommaList('triggers', values.triggers) }
        : {}),
      ...(values['external-ref'] !== undefined ? { externalRef: values['external-ref'] } : {}),
      ...(values['max-rounds'] !== undefined
        ? { budget: { max_rounds: parsePositiveInteger('max-rounds', values['max-rounds']) } }
        : {}),
      ...(values.task !== undefined ? { taskId: values.task } : {}),
    };
    const decision =
      typeof client.updateDecision === 'function'
        ? await client.updateDecision(project, decisionId, body)
        : (
            await client.request(
              `/api/lan/projects/${encodeURIComponent(project)}/decisions/${encodeURIComponent(decisionId)}`,
              { method: 'PATCH', body },
            )
          ).decision;
    if (asJson) {
      console.log(JSON.stringify({ ...decision, decision }, null, 2));
    } else {
      printDecisionHuman(decision, 'Updated decision');
    }
    return;
  }

  if (command === 'evidence-record') {
    const project = requireValue(values, 'project');
    const targetType = requireValue(values, 'target-type');
    const targetId = requireValue(values, 'target-id');
    const kind = requireValue(values, 'kind');
    const result = requireValue(values, 'result');
    const uri = requireValue(values, 'uri');
    const body = {
      targetType,
      targetId,
      kind,
      result,
      uri,
      ...(values.metrics !== undefined
        ? { metrics: parseJsonObjectFlag('metrics', values.metrics) }
        : {}),
      ...(values['head-sha'] !== undefined ? { headSha: values['head-sha'] } : {}),
      ...(values.repo !== undefined ? { repoFullName: values.repo } : {}),
      ...(values['review-surface'] !== undefined
        ? { reviewSurface: values['review-surface'] }
        : {}),
      ...(values['env-tier'] !== undefined ? { environmentTier: values['env-tier'] } : {}),
      ...(values.task !== undefined ? { taskId: values.task } : {}),
    };
    const evidence =
      typeof client.recordEvidence === 'function'
        ? await client.recordEvidence(project, body)
        : (
            await client.request(`/api/lan/projects/${encodeURIComponent(project)}/evidence`, {
              method: 'POST',
              body,
            })
          ).evidence;
    if (asJson) {
      console.log(JSON.stringify({ ...evidence, evidence }, null, 2));
    } else {
      printEvidenceHuman(evidence, 'Recorded evidence');
    }
    return;
  }

  if (command === 'task-link') {
    const project = requireValue(values, 'project');
    const taskId = requireValue(values, 'task');
    const hasAnyLinkFlag = [
      values.outcomes,
      values.decisions,
      values.means,
      values.evidence,
      values.prs,
      values.code,
      values.intent,
    ].some((value) => value !== undefined);
    if (!hasAnyLinkFlag) {
      throw new UsageError(
        'task-link requires at least one of --outcomes, --decisions, --means, --evidence, --prs, --code, --intent',
      );
    }
    if (booleans.has('merge') && booleans.has('replace')) {
      throw new UsageError('task-link: pass only one of --merge or --replace');
    }
    const mode =
      values.mode ??
      (booleans.has('merge') ? 'merge' : booleans.has('replace') ? 'replace' : undefined);
    if (mode !== undefined && mode !== 'merge' && mode !== 'replace') {
      throw new UsageError('Invalid --mode: expected "merge" or "replace"');
    }
    const linkInput = {
      ...(values.outcomes !== undefined
        ? { outcomeIds: parseCommaList('outcomes', values.outcomes) }
        : {}),
      ...(values.decisions !== undefined
        ? { decisionIds: parseCommaList('decisions', values.decisions) }
        : {}),
      ...(values.means !== undefined ? { meansKeys: parseCommaList('means', values.means) } : {}),
      ...(values.evidence !== undefined
        ? { evidenceIds: parseCommaList('evidence', values.evidence) }
        : {}),
      ...(values.prs !== undefined ? { pullRequests: parseCommaList('prs', values.prs) } : {}),
      ...(values.code !== undefined ? { codePaths: parseCommaList('code', values.code) } : {}),
      ...(values.intent !== undefined ? { intentLabel: values.intent } : {}),
      ...(mode !== undefined ? { mode } : {}),
    };
    // Backward compatible default: PUT per-field replace. --merge uses
    // PATCH so existing outcome/decision/evidence links are preserved.
    const links =
      mode === 'merge' && typeof client.patchTaskLinks === 'function'
        ? await client.patchTaskLinks(project, taskId, linkInput)
        : await client.putTaskLinks(project, taskId, linkInput);
    if (asJson) {
      console.log(JSON.stringify({ ...links, links }, null, 2));
    } else {
      console.log(
        `Linked task ${sanitizeTerminal(taskId)} on ${sanitizeTerminal(project)} (version ${sanitizeTerminal(links.version)})`,
      );
      console.log(
        `  outcomes=${(links.outcomeIds ?? []).map((v) => sanitizeTerminal(v)).join(',') || '-'} decisions=${(links.decisionIds ?? []).map((v) => sanitizeTerminal(v)).join(',') || '-'} means=${(links.meansKeys ?? []).map((v) => sanitizeTerminal(v)).join(',') || '-'} evidence=${(links.evidenceIds ?? []).map((v) => sanitizeTerminal(v)).join(',') || '-'} prs=${(links.pullRequests ?? []).map((v) => sanitizeTerminal(v)).join(',') || '-'} code=${(links.codePaths ?? []).map((v) => sanitizeTerminal(v)).join(',') || '-'}`,
      );
    }
    return;
  }

  throw new UsageError(`Unknown command: ${command}`);
}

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
