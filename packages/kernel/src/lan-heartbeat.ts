import type { LanHeartbeatOptions, RenewTaskInput } from './lan-team.js';
import type { MachineCapacitySnapshot } from './machine-coordinator.js';

/** Smallest interval a heartbeat loop may use, even if a smaller value is configured. */
export const MIN_HEARTBEAT_INTERVAL_MS = 1000;
/** Largest interval a heartbeat loop may use. */
export const MAX_HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000;
/** Default delay between heartbeat ticks when no interval is configured. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
/** Default number of consecutive failed heartbeats after which a loop stops itself. */
export const DEFAULT_HEARTBEAT_MAX_CONSECUTIVE_FAILURES = 5;
/** Most recent tick summaries retained by a loop; older ones are dropped to bound memory. */
const MAX_RETAINED_TICK_SUMMARIES = 100;

export interface HeartbeatOwnedTask {
  projectId: string;
  taskId: string;
  leaseMs?: number;
}

export type HeartbeatTaskRef = HeartbeatOwnedTask;

/**
 * Flexible input shape accepted for owned tasks. Besides the canonical
 * `{ projectId, taskId }` form this tolerates `{ project, id }` and full LAN
 * task records (`{ projectId, id, ... }`) so callers can pass `listTasks`
 * results straight through.
 */
export interface HeartbeatOwnedTaskInput {
  projectId?: string;
  project?: string;
  taskId?: string;
  id?: string;
  leaseMs?: number;
  [key: string]: unknown;
}

export interface HeartbeatTickContext {
  /** 1-based tick number within a loop (always 1 for a standalone tick). */
  tick: number;
  signal?: AbortSignal;
  agents?: unknown;
  capacity?: MachineCapacitySnapshot;
  capabilities?: string[];
}

export type HeartbeatFunction = (context: HeartbeatTickContext) => Promise<unknown> | unknown;

export type RenewTaskLeaseFunction = (
  task: HeartbeatOwnedTask,
  context: HeartbeatTickContext,
) => Promise<unknown> | unknown;

/**
 * Structural subset of `LanTeamClient` used when deps are passed a `client`
 * instead of bare functions. `renewTask` follows the real client signature
 * `(projectId, taskId, input)`; `renewTaskLease` is the object-style alias.
 */
export interface HeartbeatClientLike {
  heartbeat: (agents?: unknown, options?: LanHeartbeatOptions) => Promise<unknown>;
  renewTask?: (projectId: string, taskId: string, input?: RenewTaskInput) => Promise<unknown>;
  renewTaskLease?: (task: HeartbeatOwnedTask, context?: HeartbeatTickContext) => Promise<unknown>;
}

export interface HeartbeatLoopDeps {
  /** Object-style heartbeat function, called once per tick with the resolved tick context. */
  heartbeat?: HeartbeatFunction;
  /** LAN client (e.g. `LanTeamClient`) used when `heartbeat` is not supplied directly. */
  client?: HeartbeatClientLike;
  /** Renew one owned task lease. An individual rejection is collected, never fatal to the tick. */
  renewTaskLease?: RenewTaskLeaseFunction;
  /** Object-style alias for `renewTaskLease` when supplied as a bare function dep. */
  renewTask?: RenewTaskLeaseFunction;
  /** Agents payload for the heartbeat: a value, or a (possibly async) factory re-run every tick. */
  agents?: unknown | (() => unknown | Promise<unknown>);
  /** Capacity snapshot attached to each heartbeat: a value, or a factory re-read every tick. */
  capacity?:
    | MachineCapacitySnapshot
    | (() => MachineCapacitySnapshot | undefined | Promise<MachineCapacitySnapshot | undefined>);
  /** Preferred over `capacity` when both are supplied. */
  getCapacity?: () =>
    | MachineCapacitySnapshot
    | undefined
    | Promise<MachineCapacitySnapshot | undefined>;
  /** Extra node capabilities advertised with each heartbeat. */
  capabilities?: string[] | string;
  /**
   * Tasks owned by this node whose leases should be renewed each tick: a
   * static list, or a factory re-run every tick so completions/releases drop out.
   */
  activeTasks?:
    | readonly HeartbeatOwnedTaskInput[]
    | (() => readonly HeartbeatOwnedTaskInput[] | Promise<readonly HeartbeatOwnedTaskInput[]>);
  /** Dynamic owned-task source; combined (deduped) with `activeTasks`/`tasks` when several are given. */
  listActiveTasks?: () =>
    | readonly HeartbeatOwnedTaskInput[]
    | Promise<readonly HeartbeatOwnedTaskInput[]>;
  /** Alias for `listActiveTasks`. */
  getActiveTasks?: () =>
    | readonly HeartbeatOwnedTaskInput[]
    | Promise<readonly HeartbeatOwnedTaskInput[]>;
  /** Alias static list for `activeTasks`. */
  tasks?: readonly HeartbeatOwnedTaskInput[];
  /** Delay between ticks. Clamped to [MIN_HEARTBEAT_INTERVAL_MS, MAX_HEARTBEAT_INTERVAL_MS]. */
  intervalMs?: number;
  /**
   * Stop the loop after this many consecutive *heartbeat* failures. Renewal
   * failures are per-task (a completed task can never renew again) and do not
   * count towards this limit. `<= 0` or `Infinity` disables the limit.
   */
  maxConsecutiveFailures?: number;
  /** Called with the structured summary after every tick. A throwing callback never stops the loop. */
  onTick?: (summary: HeartbeatTickSummary) => void | Promise<void>;
  signal?: AbortSignal;
  /** Injectable clock (epoch ms); primarily for tests. */
  now?: () => number;
  /** Injectable sleep; primarily for tests. Receives the loop abort signal. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void> | void;
}

export interface HeartbeatRenewalFailure {
  projectId: string;
  taskId: string;
  error: string;
}

export interface HeartbeatTickSummary {
  tick: number;
  startedAt: string;
  finishedAt: string;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  /** True only when the heartbeat itself succeeded. */
  heartbeatOk: boolean;
  /** Overall tick success: heartbeat succeeded and no renewal failed. */
  ok: boolean;
  heartbeatResult?: unknown;
  /** First error message seen this tick (heartbeat, capacity/agents, or task listing). */
  error?: string;
  /** Number of lease renewals attempted this tick. */
  attemptedCount: number;
  renewedCount: number;
  failedCount: number;
  renewedTasks: HeartbeatOwnedTask[];
  failedTasks: HeartbeatRenewalFailure[];
  /** Consecutive heartbeat failures up to and including this tick (0 after a success). */
  consecutiveFailures: number;
  aborted: boolean;
}

export interface HeartbeatTickOptions {
  tick?: number;
  consecutiveFailures?: number;
  signal?: AbortSignal;
}

export interface HeartbeatLoopResult {
  ticks: number;
  successfulTicks: number;
  failedTicks: number;
  attemptedCount: number;
  renewedCount: number;
  failedCount: number;
  consecutiveFailures: number;
  stopped: boolean;
  aborted: boolean;
  stoppedByMaxConsecutiveFailures: boolean;
  lastTick?: HeartbeatTickSummary;
  /**
   * Only the most recent ticks (at most the last 100); older summaries are
   * dropped as the loop runs so long-lived loops stay memory-bounded. Use
   * `ticks` and the aggregate counts for totals covering every tick.
   */
  summaries: HeartbeatTickSummary[];
}

export interface HeartbeatLoopHandle extends PromiseLike<HeartbeatLoopResult> {
  stop: () => void;
  done: Promise<HeartbeatLoopResult>;
  /** Alias for `done`. */
  promise: Promise<HeartbeatLoopResult>;
  readonly stopped: boolean;
  /** Effective (clamped) interval between ticks. */
  readonly intervalMs: number;
  /** Effective consecutive-heartbeat-failure limit (`Infinity` when disabled). */
  readonly maxConsecutiveFailures: number;
  then: PromiseLike<HeartbeatLoopResult>['then'];
  catch: Promise<HeartbeatLoopResult>['catch'];
  finally: Promise<HeartbeatLoopResult>['finally'];
}

/** Clamp a configured interval to safe bounds; non-finite input falls back to the default. */
export function normalizeHeartbeatIntervalMs(value?: number | null): number {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return DEFAULT_HEARTBEAT_INTERVAL_MS;
  }
  if (value === Infinity) {
    return MAX_HEARTBEAT_INTERVAL_MS;
  }
  const floored = Math.floor(value);
  return Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.max(MIN_HEARTBEAT_INTERVAL_MS, floored));
}

/** Normalize the consecutive-failure limit; `<= 0`/`Infinity` disable it. */
export function normalizeMaxConsecutiveFailures(value?: number | null): number {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return DEFAULT_HEARTBEAT_MAX_CONSECUTIVE_FAILURES;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return Infinity;
  }
  return Math.max(1, Math.floor(value));
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Normalize arbitrary owned-task inputs to deduped `{ projectId, taskId }`
 * refs (first occurrence wins). Entries without both ids are dropped.
 */
export function normalizeHeartbeatTasks(
  input: readonly HeartbeatOwnedTaskInput[] | null | undefined,
): HeartbeatOwnedTask[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const seen = new Set<string>();
  const tasks: HeartbeatOwnedTask[] = [];
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const projectId = cleanString(entry.projectId ?? entry.project);
    const taskId = cleanString(entry.taskId ?? entry.id);
    if (projectId === '' || taskId === '') {
      continue;
    }
    const key = `${projectId}:${taskId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const leaseMs =
      typeof entry.leaseMs === 'number' && Number.isFinite(entry.leaseMs) && entry.leaseMs > 0
        ? Math.floor(entry.leaseMs)
        : undefined;
    tasks.push({ projectId, taskId, ...(leaseMs !== undefined ? { leaseMs } : {}) });
  }
  return tasks;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message === '' ? error.name : error.message;
  }
  if (typeof error === 'string' && error !== '') {
    return error;
  }
  try {
    return String(error);
  } catch {
    return 'Unknown error';
  }
}

function assertHeartbeatDeps(
  deps: HeartbeatLoopDeps | null | undefined,
): asserts deps is HeartbeatLoopDeps {
  if (deps === null || typeof deps !== 'object') {
    throw new TypeError('heartbeat deps must be an object with a heartbeat function or client');
  }
  if (typeof deps.heartbeat !== 'function' && typeof deps.client?.heartbeat !== 'function') {
    throw new TypeError(
      'heartbeat deps require a heartbeat function or a client with a heartbeat() method',
    );
  }
}

function normalizeCapabilities(capabilities: string[] | string | undefined): string[] | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  const parts = Array.isArray(capabilities) ? capabilities : capabilities.split(',');
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const part of parts) {
    const value = String(part).trim();
    if (value !== '' && !seen.has(value)) {
      seen.add(value);
      clean.push(value);
    }
  }
  return clean.length > 0 ? clean : undefined;
}

async function resolveAgents(deps: HeartbeatLoopDeps): Promise<unknown> {
  return typeof deps.agents === 'function'
    ? await (deps.agents as () => unknown | Promise<unknown>)()
    : deps.agents;
}

async function resolveCapacity(
  deps: HeartbeatLoopDeps,
): Promise<MachineCapacitySnapshot | undefined> {
  if (typeof deps.getCapacity === 'function') {
    return await deps.getCapacity();
  }
  return typeof deps.capacity === 'function'
    ? await (
        deps.capacity as () =>
          | MachineCapacitySnapshot
          | undefined
          | Promise<MachineCapacitySnapshot | undefined>
      )()
    : deps.capacity;
}

async function resolveTasks(deps: HeartbeatLoopDeps): Promise<HeartbeatOwnedTask[]> {
  const collected: HeartbeatOwnedTaskInput[] = [];
  const collect = async (
    source:
      | readonly HeartbeatOwnedTaskInput[]
      | (() => readonly HeartbeatOwnedTaskInput[] | Promise<readonly HeartbeatOwnedTaskInput[]>)
      | undefined,
  ): Promise<void> => {
    if (source === undefined) {
      return;
    }
    const value = typeof source === 'function' ? await source() : source;
    if (Array.isArray(value)) {
      collected.push(...value);
    }
  };
  await collect(deps.listActiveTasks);
  await collect(deps.getActiveTasks);
  await collect(deps.activeTasks);
  await collect(deps.tasks);
  return normalizeHeartbeatTasks(collected);
}

async function invokeHeartbeat(
  deps: HeartbeatLoopDeps,
  context: HeartbeatTickContext,
): Promise<unknown> {
  if (typeof deps.heartbeat === 'function') {
    return await deps.heartbeat(context);
  }
  const client = deps.client;
  if (client === undefined || typeof client.heartbeat !== 'function') {
    throw new TypeError(
      'heartbeat deps require a heartbeat function or a client with a heartbeat() method',
    );
  }
  const options: LanHeartbeatOptions = {
    ...(context.capacity !== undefined ? { capacity: context.capacity } : {}),
    ...(context.capabilities !== undefined ? { capabilities: context.capabilities } : {}),
  };
  return Object.keys(options).length > 0
    ? await client.heartbeat(context.agents, options)
    : await client.heartbeat(context.agents);
}

async function invokeRenewal(
  deps: HeartbeatLoopDeps,
  task: HeartbeatOwnedTask,
  context: HeartbeatTickContext,
): Promise<unknown> {
  if (typeof deps.renewTaskLease === 'function') {
    return await deps.renewTaskLease(task, context);
  }
  if (typeof deps.renewTask === 'function') {
    return await deps.renewTask(task, context);
  }
  const client = deps.client;
  if (client !== undefined) {
    if (typeof client.renewTaskLease === 'function') {
      // Tolerate positional-style implementations `(projectId, taskId, input?)`
      // alongside the object-style `(task, context?)` used by bare function deps.
      if (client.renewTaskLease.length >= 2) {
        const positional = client.renewTaskLease as unknown as (
          projectId: string,
          taskId: string,
          input?: RenewTaskInput,
        ) => Promise<unknown>;
        return await positional(
          task.projectId,
          task.taskId,
          task.leaseMs !== undefined ? { leaseMs: task.leaseMs } : {},
        );
      }
      return await client.renewTaskLease(task, context);
    }
    if (typeof client.renewTask === 'function') {
      return await client.renewTask(
        task.projectId,
        task.taskId,
        task.leaseMs !== undefined ? { leaseMs: task.leaseMs } : {},
      );
    }
  }
  throw new Error(
    `Cannot renew lease for ${task.projectId}:${task.taskId}: no renewTaskLease dependency provided`,
  );
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface TickState {
  tick: number;
  consecutiveFailures: number;
  signal?: AbortSignal;
}

async function executeTick(
  deps: HeartbeatLoopDeps,
  state: TickState,
): Promise<HeartbeatTickSummary> {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const signal = state.signal;
  const startedAtMs = now();
  let heartbeatOk = false;
  let heartbeatResult: unknown;
  let error: string | undefined;
  const rememberError = (candidate: unknown): void => {
    if (error === undefined) {
      error = errorMessage(candidate);
    }
  };

  let agents: unknown;
  let capacity: MachineCapacitySnapshot | undefined;
  try {
    agents = await resolveAgents(deps);
  } catch (caught) {
    rememberError(caught);
  }
  try {
    capacity = await resolveCapacity(deps);
  } catch (caught) {
    rememberError(caught);
  }
  const capabilities = normalizeCapabilities(deps.capabilities);
  const context: HeartbeatTickContext = {
    tick: state.tick,
    ...(signal !== undefined ? { signal } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(capacity !== undefined ? { capacity } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };

  if (signal?.aborted) {
    rememberError(new Error('Heartbeat tick aborted before heartbeat'));
  } else {
    try {
      heartbeatResult = await invokeHeartbeat(deps, context);
      heartbeatOk = true;
    } catch (caught) {
      rememberError(caught);
    }
  }

  const renewedTasks: HeartbeatOwnedTask[] = [];
  const failedTasks: HeartbeatRenewalFailure[] = [];
  if (!signal?.aborted) {
    let ownedTasks: HeartbeatOwnedTask[] = [];
    try {
      ownedTasks = await resolveTasks(deps);
    } catch (caught) {
      rememberError(caught);
    }
    // Sequential on purpose: deterministic order, no thundering herd against
    // the coordinator, and one completed/released task cannot affect the rest.
    for (const task of ownedTasks) {
      if (signal?.aborted) {
        break;
      }
      try {
        await invokeRenewal(deps, task, context);
        renewedTasks.push(task);
      } catch (caught) {
        failedTasks.push({
          projectId: task.projectId,
          taskId: task.taskId,
          error: errorMessage(caught),
        });
      }
    }
  }

  const finishedAtMs = now();
  const consecutiveFailures = heartbeatOk ? 0 : state.consecutiveFailures + 1;
  const summary: HeartbeatTickSummary = {
    tick: state.tick,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    startedAtMs,
    finishedAtMs,
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
    heartbeatOk,
    ok: heartbeatOk && failedTasks.length === 0 && error === undefined,
    ...(heartbeatResult !== undefined ? { heartbeatResult } : {}),
    ...(error !== undefined ? { error } : {}),
    attemptedCount: renewedTasks.length + failedTasks.length,
    renewedCount: renewedTasks.length,
    failedCount: failedTasks.length,
    renewedTasks,
    failedTasks,
    consecutiveFailures,
    aborted: signal?.aborted ?? false,
  };

  if (typeof deps.onTick === 'function') {
    try {
      await deps.onTick(summary);
    } catch {
      // A broken observer must never crash the heartbeat loop.
    }
  }
  return summary;
}

function tickOptionsFrom(
  options: number | HeartbeatTickOptions | undefined,
  deps: HeartbeatLoopDeps,
): Required<Pick<HeartbeatTickOptions, 'tick' | 'consecutiveFailures'>> & {
  signal?: AbortSignal;
} {
  const raw: HeartbeatTickOptions =
    typeof options === 'number' ? { tick: options } : (options ?? {});
  const tick =
    typeof raw.tick === 'number' && Number.isFinite(raw.tick) && raw.tick >= 1
      ? Math.floor(raw.tick)
      : 1;
  const consecutiveFailures =
    typeof raw.consecutiveFailures === 'number' &&
    Number.isFinite(raw.consecutiveFailures) &&
    raw.consecutiveFailures >= 0
      ? Math.floor(raw.consecutiveFailures)
      : 0;
  const signal = raw.signal ?? deps.signal;
  return { tick, consecutiveFailures, ...(signal !== undefined ? { signal } : {}) };
}

/**
 * Run one heartbeat tick: resolve agents/capacity, heartbeat, then renew the
 * lease of every owned task sequentially. Runtime failures (heartbeat down,
 * a task already completed/released, a throwing capacity probe) are captured
 * in the returned summary instead of thrown; only a missing heartbeat
 * dependency (a programming error) rejects.
 */
export async function runHeartbeatTick(
  deps: HeartbeatLoopDeps,
  options?: number | HeartbeatTickOptions,
): Promise<HeartbeatTickSummary> {
  assertHeartbeatDeps(deps);
  const state = tickOptionsFrom(options, deps);
  return executeTick(deps, state);
}

/**
 * Start a heartbeat loop: tick immediately, then wait `intervalMs` (clamped)
 * between ticks. Stop with `stop()` or an aborting `signal`; the loop also
 * stops itself after `maxConsecutiveFailures` consecutive heartbeat failures
 * (renewal failures alone never stop it). The returned handle is awaitable
 * and its `done` promise resolves with the aggregate result.
 *
 * @throws {TypeError} synchronously when no heartbeat function/client is given.
 */
export function createHeartbeatLoop(deps: HeartbeatLoopDeps): HeartbeatLoopHandle {
  assertHeartbeatDeps(deps);
  const intervalMs = normalizeHeartbeatIntervalMs(deps.intervalMs);
  const maxConsecutiveFailures = normalizeMaxConsecutiveFailures(deps.maxConsecutiveFailures);
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : defaultSleep;
  const controller = new AbortController();
  let stopRequested = false;

  const onExternalAbort = (): void => {
    controller.abort();
  };
  if (deps.signal?.aborted) {
    controller.abort();
  } else {
    deps.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const done = (async (): Promise<HeartbeatLoopResult> => {
    const summaries: HeartbeatTickSummary[] = [];
    let ticks = 0;
    let successfulTicks = 0;
    let failedTicks = 0;
    let attemptedCount = 0;
    let renewedCount = 0;
    let failedCount = 0;
    let consecutiveFailures = 0;
    let stoppedByMaxConsecutiveFailures = false;
    try {
      while (!stopRequested && !controller.signal.aborted) {
        const summary = await executeTick(deps, {
          tick: ticks + 1,
          consecutiveFailures,
          signal: controller.signal,
        });
        summaries.push(summary);
        ticks += 1;
        if (summaries.length > MAX_RETAINED_TICK_SUMMARIES) {
          summaries.shift();
        }
        attemptedCount += summary.attemptedCount;
        renewedCount += summary.renewedCount;
        failedCount += summary.failedCount;
        if (summary.heartbeatOk) {
          successfulTicks += 1;
        } else {
          failedTicks += 1;
        }
        consecutiveFailures = summary.consecutiveFailures;
        if (stopRequested || controller.signal.aborted) {
          break;
        }
        if (
          Number.isFinite(maxConsecutiveFailures) &&
          consecutiveFailures >= maxConsecutiveFailures
        ) {
          stoppedByMaxConsecutiveFailures = true;
          break;
        }
        await sleep(intervalMs, controller.signal);
      }
    } finally {
      deps.signal?.removeEventListener('abort', onExternalAbort);
    }
    return {
      ticks,
      successfulTicks,
      failedTicks,
      attemptedCount,
      renewedCount,
      failedCount,
      consecutiveFailures,
      stopped: stopRequested || controller.signal.aborted || stoppedByMaxConsecutiveFailures,
      aborted: controller.signal.aborted,
      stoppedByMaxConsecutiveFailures,
      ...(summaries.length > 0 ? { lastTick: summaries[summaries.length - 1] } : {}),
      summaries,
    };
  })();

  const handle: HeartbeatLoopHandle = {
    stop: (): void => {
      if (stopRequested) {
        return;
      }
      stopRequested = true;
      controller.abort();
    },
    done,
    promise: done,
    get stopped(): boolean {
      return stopRequested || controller.signal.aborted;
    },
    intervalMs,
    maxConsecutiveFailures,
    // biome-ignore lint/suspicious/noThenProperty: the loop handle is intentionally awaitable, delegating to `done`
    then: (onFulfilled, onRejected) => done.then(onFulfilled, onRejected),
    catch: (onRejected) => done.catch(onRejected),
    finally: (onFinally) => done.finally(onFinally),
  };
  return handle;
}
