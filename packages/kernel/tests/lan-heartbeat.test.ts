import {
  createHeartbeatLoop,
  type readMachineCapacitySnapshot,
  runHeartbeatTick,
} from '@intentmeans/kernel';
import { describe, expect, it, vi } from 'vitest';

type HeartbeatLoopDeps = Parameters<typeof createHeartbeatLoop>[0];
type HeartbeatClientLike = NonNullable<HeartbeatLoopDeps['client']>;
type HeartbeatLoopHandle = ReturnType<typeof createHeartbeatLoop>;
type HeartbeatTickSummary = Awaited<ReturnType<typeof runHeartbeatTick>>;
type RenewTaskLease = NonNullable<HeartbeatLoopDeps['renewTaskLease']>;
type HeartbeatOwnedTask = Parameters<RenewTaskLease>[0];
type HeartbeatTickContext = Parameters<RenewTaskLease>[1];
type MachineCapacitySnapshot = ReturnType<typeof readMachineCapacitySnapshot>;

const capacityFixture: MachineCapacitySnapshot = {
  updatedAt: '2026-12-28T00:00:00.000Z',
  hostname: 'test-node',
  cpuCount: 8,
  loadAvg1m: 1.25,
  freeMemMb: 4096,
  totalMemMb: 16384,
  diskFreeGb: 100,
  quiesced: false,
  activeSlots: 1,
  waitingJobs: 0,
  pools: [],
};

function makeNow(start = 1_700_000_000_000, step = 25): () => number {
  let current = start;
  return () => {
    const value = current;
    current += step;
    return value;
  };
}

/** Starts a loop with these settings, stops it at once, and returns the settings it settled on. */
async function loopSettings(deps: Partial<HeartbeatLoopDeps>) {
  const loop = createHeartbeatLoop({ heartbeat: async () => ({}), ...deps });
  loop.stop();
  await loop.done;
  return { intervalMs: loop.intervalMs, maxConsecutiveFailures: loop.maxConsecutiveFailures };
}

describe('heartbeat interval', () => {
  it('defaults and clamps to safe bounds', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: null is malformed runtime input
    const interval = async (value: any) => (await loopSettings({ intervalMs: value })).intervalMs;
    const fallback = await interval(undefined);
    expect(await interval(null)).toBe(fallback);
    expect(await interval(Number.NaN)).toBe(fallback);
    expect(await interval(0)).toBe(1000);
    expect(await interval(1)).toBe(1000);
    expect(await interval(999)).toBe(1000);
    expect(await interval(-5000)).toBe(1000);
    expect(await interval(1500.9)).toBe(1500);
    expect(await interval(60_000)).toBe(60_000);
    const longest = await interval(Number.MAX_SAFE_INTEGER);
    expect(longest).toBeGreaterThan(fallback);
    expect(await interval(Infinity)).toBe(longest);
  });
});

describe('heartbeat failure limit', () => {
  it('defaults, floors, and treats <= 0 / Infinity as disabled', async () => {
    const limit = async (value: number | undefined) =>
      (await loopSettings({ maxConsecutiveFailures: value })).maxConsecutiveFailures;
    expect(await limit(undefined)).toBe(5);
    expect(await limit(Number.NaN)).toBe(5);
    expect(await limit(3.9)).toBe(3);
    expect(await limit(0)).toBe(Infinity);
    expect(await limit(-2)).toBe(Infinity);
    expect(await limit(Infinity)).toBe(Infinity);
  });
});

/** The leases one tick renews for this input. */
async function renewedFor(tasks: unknown): Promise<HeartbeatOwnedTask[]> {
  const renewed: HeartbeatOwnedTask[] = [];
  await runHeartbeatTick({
    heartbeat: async () => ({}),
    renewTaskLease: async (task) => {
      renewed.push(task);
    },
    activeTasks: tasks,
  } as HeartbeatLoopDeps);
  return renewed;
}

describe('tasks a heartbeat renews', () => {
  it('accepts canonical, alias, and full task-record shapes', async () => {
    expect(
      await renewedFor([
        { projectId: 'proj-a', taskId: 'task-1' },
        { project: ' proj-b ', id: ' task-2 ' },
        { projectId: 'proj-c', id: 'task-3', leaseMs: 1234.7, title: 'ignored' },
      ]),
    ).toEqual([
      { projectId: 'proj-a', taskId: 'task-1' },
      { projectId: 'proj-b', taskId: 'task-2' },
      { projectId: 'proj-c', taskId: 'task-3', leaseMs: 1234 },
    ]);
  });

  it('dedupes, drops invalid entries, and drops invalid leaseMs', async () => {
    expect(
      await renewedFor([
        { projectId: 'p', taskId: 't', leaseMs: -5 },
        { projectId: 'p', taskId: 't' },
        { projectId: '', taskId: 't' },
        { projectId: 'p', taskId: '  ' },
        {},
        null,
        'task-9',
      ]),
    ).toEqual([{ projectId: 'p', taskId: 't' }]);
    expect(await renewedFor(undefined)).toEqual([]);
    expect(await renewedFor(null)).toEqual([]);
  });
});

describe('runHeartbeatTick', () => {
  it('heartbeats with agents/capacity/capabilities, renews sequentially, and reports a structured summary', async () => {
    const heartbeat = vi.fn<(context: HeartbeatTickContext) => Promise<unknown>>(async () => ({
      ok: true,
      serverTime: '2026-12-28T00:00:00.000Z',
    }));
    const order: string[] = [];
    const renewTaskLease = vi.fn(async (task: { projectId: string; taskId: string }) => {
      order.push(`${task.projectId}:${task.taskId}`);
      return { id: task.taskId };
    });
    const onTick = vi.fn();
    const summary = await runHeartbeatTick(
      {
        heartbeat,
        renewTaskLease,
        agents: () => [{ id: 'opencode' }],
        getCapacity: () => capacityFixture,
        capabilities: ' gpu, gpu , ,fast ',
        activeTasks: [
          { projectId: 'proj-a', taskId: 'task-1' },
          { projectId: 'proj-a', taskId: 'task-2', leaseMs: 5000 },
        ],
        onTick,
        now: makeNow(),
      },
      7,
    );

    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(heartbeat.mock.calls[0]?.[0]).toMatchObject({
      tick: 7,
      agents: [{ id: 'opencode' }],
      capacity: capacityFixture,
      capabilities: ['gpu', 'fast'],
    });
    expect(order).toEqual(['proj-a:task-1', 'proj-a:task-2']);
    expect(renewTaskLease.mock.calls[1]?.[0]).toEqual({
      projectId: 'proj-a',
      taskId: 'task-2',
      leaseMs: 5000,
    });

    expect(summary).toMatchObject({
      tick: 7,
      heartbeatOk: true,
      ok: true,
      attemptedCount: 2,
      renewedCount: 2,
      failedCount: 0,
      renewedTasks: [
        { projectId: 'proj-a', taskId: 'task-1' },
        { projectId: 'proj-a', taskId: 'task-2', leaseMs: 5000 },
      ],
      failedTasks: [],
      consecutiveFailures: 0,
      aborted: false,
      durationMs: 25,
    });
    expect(summary.heartbeatResult).toEqual({
      ok: true,
      serverTime: '2026-12-28T00:00:00.000Z',
    });
    expect(Date.parse(summary.startedAt)).toBe(summary.startedAtMs);
    expect(Date.parse(summary.finishedAt)).toBe(summary.finishedAtMs);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(onTick.mock.calls[0]?.[0]).toBe(summary);
  });

  it('collects a failed renewal (e.g. task already completed) without crashing the tick', async () => {
    const heartbeat = vi.fn(async () => ({ ok: true }));
    const renewTaskLease = vi.fn(async (task: { taskId: string }) => {
      if (task.taskId === 'done-task') {
        throw new Error('task is completed');
      }
      return {};
    });
    const summary = await runHeartbeatTick({
      heartbeat,
      renewTaskLease,
      now: makeNow(),
      activeTasks: [
        { projectId: 'p', taskId: 'done-task' },
        { projectId: 'p', taskId: 'live-task' },
      ],
    });
    expect(summary.heartbeatOk).toBe(true);
    expect(summary.ok).toBe(false);
    expect(summary.renewedCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.failedTasks).toEqual([
      { projectId: 'p', taskId: 'done-task', error: 'task is completed' },
    ]);
    expect(summary.renewedTasks).toEqual([{ projectId: 'p', taskId: 'live-task' }]);
    // Renewal failures are not tick-level errors.
    expect(summary.error).toBeUndefined();
  });

  it('records a heartbeat failure, still attempts renewals, and increments consecutive failures', async () => {
    const heartbeat = vi.fn(async () => {
      throw new Error('coordinator unreachable');
    });
    const renewTaskLease = vi.fn(async () => ({}));
    const summary = await runHeartbeatTick(
      { heartbeat, renewTaskLease, now: makeNow(), activeTasks: [{ projectId: 'p', taskId: 't' }] },
      { consecutiveFailures: 2 },
    );
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(renewTaskLease).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      heartbeatOk: false,
      ok: false,
      error: 'coordinator unreachable',
      renewedCount: 1,
      consecutiveFailures: 3,
    });
  });

  it('resets consecutive failures after a successful heartbeat', async () => {
    const summary = await runHeartbeatTick(
      { heartbeat: vi.fn(async () => ({})), now: makeNow() },
      { consecutiveFailures: 4 },
    );
    expect(summary.consecutiveFailures).toBe(0);
    expect(summary.tick).toBe(1);
  });

  it('unions dynamic and static task sources, deduped, across ticks', async () => {
    const renewTaskLease = vi.fn(async () => ({}));
    const listed: Array<{ projectId: string; taskId: string }> = [
      { projectId: 'p', taskId: 'dynamic' },
    ];
    const deps = {
      heartbeat: vi.fn(async () => ({})),
      renewTaskLease,
      now: makeNow(),
      listActiveTasks: async () => listed,
      tasks: [{ projectId: 'p', taskId: 'static' }],
    };
    const first = await runHeartbeatTick(deps);
    expect(first.renewedTasks).toEqual([
      { projectId: 'p', taskId: 'dynamic' },
      { projectId: 'p', taskId: 'static' },
    ]);
    listed.push({ projectId: 'p', taskId: 'later' });
    const second = await runHeartbeatTick(deps, 2);
    expect(second.tick).toBe(2);
    expect(second.renewedTasks.map((task) => task.taskId)).toEqual(['dynamic', 'later', 'static']);
  });

  it('counts every renewal as failed when no renewal function is configured', async () => {
    const summary = await runHeartbeatTick({
      heartbeat: vi.fn(async () => ({})),
      now: makeNow(),
      activeTasks: [{ projectId: 'p', taskId: 't' }],
    });
    expect(summary.heartbeatOk).toBe(true);
    expect(summary.failedCount).toBe(1);
    expect(summary.failedTasks[0]?.error).toContain('no renewTaskLease');
  });

  it('adapts a LanTeamClient-shaped client: heartbeat(agents, options) and renewTask(project, task, input)', async () => {
    const client: HeartbeatClientLike = {
      heartbeat: vi.fn(async () => ({ ok: true, serverTime: 'now' })),
      renewTask: vi.fn(async () => ({})),
    };
    const summary = await runHeartbeatTick({
      client,
      agents: [{ id: 'codex' }],
      capacity: capacityFixture,
      capabilities: ['gpu'],
      now: makeNow(),
      activeTasks: [{ projectId: 'proj', taskId: 'task-1', leaseMs: 9000 }],
    });
    expect(client.heartbeat).toHaveBeenCalledWith([{ id: 'codex' }], {
      capacity: capacityFixture,
      capabilities: ['gpu'],
    });
    expect(client.renewTask).toHaveBeenCalledWith('proj', 'task-1', { leaseMs: 9000 });
    expect(summary.ok).toBe(true);
  });

  it('omits the options argument for a bare client heartbeat with no capacity/capabilities', async () => {
    const client: HeartbeatClientLike = {
      heartbeat: vi.fn(async () => ({ ok: true })),
    };
    await runHeartbeatTick({ client, agents: ['a'], now: makeNow() });
    expect(client.heartbeat).toHaveBeenCalledTimes(1);
    expect(client.heartbeat).toHaveBeenCalledWith(['a']);
    expect(vi.mocked(client.heartbeat).mock.calls[0]).toHaveLength(1);
  });

  it('supports an object-style client renewTaskLease', async () => {
    const renewTaskLease = vi.fn(async () => ({}));
    const client: HeartbeatClientLike = {
      heartbeat: vi.fn(async () => ({ ok: true })),
      renewTaskLease,
    };
    const summary = await runHeartbeatTick({
      client,
      now: makeNow(),
      activeTasks: [{ projectId: 'p', taskId: 't' }],
    });
    expect(renewTaskLease).toHaveBeenCalledTimes(1);
    expect(summary.renewedCount).toBe(1);
  });

  it('rejects when no heartbeat dependency is provided', async () => {
    await expect(runHeartbeatTick({})).rejects.toThrow(TypeError);
    await expect(runHeartbeatTick({ client: {} as HeartbeatClientLike })).rejects.toThrow(
      TypeError,
    );
    expect(() => createHeartbeatLoop({})).toThrow(TypeError);
  });

  it('does not heartbeat or renew when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const heartbeat = vi.fn(async () => ({}));
    const renewTaskLease = vi.fn(async () => ({}));
    const summary = await runHeartbeatTick({
      heartbeat,
      renewTaskLease,
      now: makeNow(),
      signal: controller.signal,
      activeTasks: [{ projectId: 'p', taskId: 't' }],
    });
    expect(heartbeat).not.toHaveBeenCalled();
    expect(renewTaskLease).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      heartbeatOk: false,
      aborted: true,
      attemptedCount: 0,
      consecutiveFailures: 1,
    });
    expect(summary.error).toContain('aborted');
  });

  it('stops renewing mid-tick when aborted between tasks', async () => {
    const controller = new AbortController();
    const renewTaskLease = vi.fn(async (task: { taskId: string }) => {
      if (task.taskId === 'first') {
        controller.abort();
      }
      return {};
    });
    const summary = await runHeartbeatTick({
      heartbeat: vi.fn(async () => ({})),
      renewTaskLease,
      now: makeNow(),
      signal: controller.signal,
      activeTasks: [
        { projectId: 'p', taskId: 'first' },
        { projectId: 'p', taskId: 'second' },
      ],
    });
    expect(renewTaskLease).toHaveBeenCalledTimes(1);
    expect(summary.renewedCount).toBe(1);
    expect(summary.aborted).toBe(true);
  });

  it('swallows a throwing onTick callback', async () => {
    const summary = await runHeartbeatTick({
      heartbeat: vi.fn(async () => ({})),
      now: makeNow(),
      onTick: () => {
        throw new Error('observer boom');
      },
    });
    expect(summary.heartbeatOk).toBe(true);
    expect(summary.ok).toBe(true);
  });

  it('captures capacity-probe failures as tick errors without losing the heartbeat', async () => {
    const summary = await runHeartbeatTick({
      heartbeat: vi.fn(async () => ({})),
      now: makeNow(),
      getCapacity: () => {
        throw new Error('lock root unreadable');
      },
    });
    expect(summary.heartbeatOk).toBe(true);
    expect(summary.ok).toBe(false);
    expect(summary.error).toBe('lock root unreadable');
  });
});

describe('createHeartbeatLoop', () => {
  it('ticks immediately, sleeps the clamped interval between ticks, and resolves via stop() from onTick', async () => {
    const heartbeat = vi.fn(async () => ({ ok: true }));
    const sleep = vi.fn(async () => undefined);
    const summaries: HeartbeatTickSummary[] = [];
    let loop!: HeartbeatLoopHandle;
    loop = createHeartbeatLoop({
      heartbeat,
      intervalMs: 1,
      sleep,
      now: makeNow(),
      activeTasks: [{ projectId: 'p', taskId: 't' }],
      renewTaskLease: vi.fn(async () => ({})),
      onTick: (summary) => {
        summaries.push(summary);
        if (summary.tick === 3) {
          loop.stop();
        }
      },
    });
    expect(loop.intervalMs).toBe(1000);

    const result = await loop.done;
    expect(heartbeat).toHaveBeenCalledTimes(3);
    // Sleeps happen between ticks only: after tick 1 and tick 2.
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000, expect.any(AbortSignal));
    expect(result).toMatchObject({
      ticks: 3,
      successfulTicks: 3,
      failedTicks: 0,
      renewedCount: 3,
      failedCount: 0,
      consecutiveFailures: 0,
      stopped: true,
      stoppedByMaxConsecutiveFailures: false,
    });
    expect(result.lastTick?.tick).toBe(3);
    expect(result.summaries.map((summary) => summary.tick)).toEqual([1, 2, 3]);
    expect(summaries).toHaveLength(3);
    expect(loop.stopped).toBe(true);
    // stop() is idempotent.
    expect(() => loop.stop()).not.toThrow();
  });

  it('is itself awaitable (thenable) in addition to exposing done/promise', async () => {
    const loop = createHeartbeatLoop({
      heartbeat: vi.fn(async () => ({})),
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      onTick: (summary) => {
        if (summary.tick === 1) {
          loop.stop();
        }
      },
    });
    expect(loop.promise).toBe(loop.done);
    const result = await loop;
    expect(result.ticks).toBe(1);
  });

  it('stops after maxConsecutiveFailures heartbeat failures without sleeping again', async () => {
    const heartbeat = vi.fn(async () => {
      throw new Error('down');
    });
    const sleep = vi.fn(async () => undefined);
    const loop = createHeartbeatLoop({
      heartbeat,
      sleep,
      now: makeNow(),
      maxConsecutiveFailures: 2,
    });
    expect(loop.maxConsecutiveFailures).toBe(2);
    const result = await loop;
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ticks: 2,
      successfulTicks: 0,
      failedTicks: 2,
      consecutiveFailures: 2,
      stoppedByMaxConsecutiveFailures: true,
    });
  });

  it('resets the consecutive-failure counter after a success', async () => {
    let call = 0;
    const heartbeat = vi.fn(async () => {
      call += 1;
      if (call % 2 === 1) {
        throw new Error(`fail ${call}`);
      }
      return {};
    });
    const seen: number[] = [];
    let loop!: HeartbeatLoopHandle;
    loop = createHeartbeatLoop({
      heartbeat,
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      maxConsecutiveFailures: 2,
      onTick: (summary) => {
        seen.push(summary.consecutiveFailures);
        if (summary.tick === 4) {
          loop.stop();
        }
      },
    });
    const result = await loop;
    expect(seen).toEqual([1, 0, 1, 0]);
    expect(result).toMatchObject({ ticks: 4, successfulTicks: 2, failedTicks: 2 });
  });

  it('does not count renewal failures toward maxConsecutiveFailures', async () => {
    const summaries: HeartbeatTickSummary[] = [];
    let loop!: HeartbeatLoopHandle;
    loop = createHeartbeatLoop({
      heartbeat: vi.fn(async () => ({})),
      renewTaskLease: vi.fn(async () => {
        throw new Error('already completed');
      }),
      activeTasks: [{ projectId: 'p', taskId: 'gone' }],
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      maxConsecutiveFailures: 1,
      onTick: (summary) => {
        summaries.push(summary);
        if (summary.tick === 3) {
          loop.stop();
        }
      },
    });
    const result = await loop;
    expect(result.ticks).toBe(3);
    expect(result.failedCount).toBe(3);
    expect(result.stoppedByMaxConsecutiveFailures).toBe(false);
    expect(summaries.every((summary) => summary.heartbeatOk)).toBe(true);
  });

  it('disables the failure limit when maxConsecutiveFailures is 0', async () => {
    let loop!: HeartbeatLoopHandle;
    loop = createHeartbeatLoop({
      heartbeat: vi.fn(async () => {
        throw new Error('down');
      }),
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      maxConsecutiveFailures: 0,
      onTick: (summary) => {
        if (summary.tick === 3) {
          loop.stop();
        }
      },
    });
    expect(loop.maxConsecutiveFailures).toBe(Infinity);
    const result = await loop;
    expect(result.failedTicks).toBe(3);
    expect(result.stoppedByMaxConsecutiveFailures).toBe(false);
  });

  it('stop() interrupts a long default sleep immediately', async () => {
    const heartbeat = vi.fn(async () => ({}));
    let notifyTick: (() => void) | undefined;
    const tickSeen = new Promise<void>((resolve) => {
      notifyTick = resolve;
    });
    const loop = createHeartbeatLoop({
      heartbeat,
      now: makeNow(),
      // Default 60s interval: only an abortable sleep lets this resolve fast.
      onTick: () => {
        notifyTick?.();
      },
    });
    await tickSeen;
    loop.stop();
    const result = await loop;
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(result.ticks).toBe(1);
    expect(result.aborted).toBe(true);
  });

  it('honours an external AbortSignal passed in deps', async () => {
    const controller = new AbortController();
    const heartbeat = vi.fn(async () => ({}));
    const loop = createHeartbeatLoop({
      heartbeat,
      signal: controller.signal,
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      onTick: (summary) => {
        if (summary.tick === 2) {
          controller.abort();
        }
      },
    });
    const result = await loop;
    expect(result.ticks).toBe(2);
    expect(result.aborted).toBe(true);
    expect(loop.stopped).toBe(true);
  });

  it('does zero ticks when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const heartbeat = vi.fn(async () => ({}));
    const loop = createHeartbeatLoop({ heartbeat, signal: controller.signal, now: makeNow() });
    const result = await loop;
    expect(heartbeat).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ticks: 0, stopped: true, aborted: true, summaries: [] });
    expect(result.lastTick).toBeUndefined();
  });

  it('re-resolves agents, capacity, and active tasks on every tick', async () => {
    const heartbeat = vi.fn<(context: HeartbeatTickContext) => Promise<unknown>>(async () => ({}));
    const renewTaskLease = vi.fn<
      (task: HeartbeatOwnedTask, context: HeartbeatTickContext) => Promise<unknown>
    >(async () => ({}));
    let agentVersion = 0;
    let loop!: HeartbeatLoopHandle;
    loop = createHeartbeatLoop({
      heartbeat,
      renewTaskLease,
      agents: () => {
        agentVersion += 1;
        return [{ id: `agent-${agentVersion}` }];
      },
      getCapacity: () => ({ ...capacityFixture, loadAvg1m: agentVersion }),
      listActiveTasks: async () => [{ projectId: 'p', taskId: `task-${agentVersion}` }],
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      onTick: (summary) => {
        if (summary.tick === 2) {
          loop.stop();
        }
      },
    });
    const result = await loop;
    expect(result.ticks).toBe(2);
    expect(heartbeat.mock.calls[0]?.[0]?.agents).toEqual([{ id: 'agent-1' }]);
    expect(heartbeat.mock.calls[1]?.[0]?.agents).toEqual([{ id: 'agent-2' }]);
    expect(renewTaskLease.mock.calls[0]?.[0]?.taskId).toBe('task-1');
    expect(renewTaskLease.mock.calls[1]?.[0]?.taskId).toBe('task-2');
  });

  it('retains only the most recent 100 summaries while counting every tick', async () => {
    const heartbeat = vi.fn<(context: HeartbeatTickContext) => Promise<unknown>>(async () => ({
      ok: true,
    }));
    const renewTaskLease = vi.fn(async () => ({}));
    const seenTicks: number[] = [];
    let loop!: HeartbeatLoopHandle;
    loop = createHeartbeatLoop({
      heartbeat,
      renewTaskLease,
      activeTasks: [{ projectId: 'p', taskId: 't' }],
      now: makeNow(),
      sleep: vi.fn(async () => undefined),
      onTick: (summary) => {
        seenTicks.push(summary.tick);
        if (summary.tick === 250) {
          loop.stop();
        }
      },
    });
    const result = await loop;
    expect(result.ticks).toBe(250);
    expect(result.summaries).toHaveLength(100);
    expect(result.summaries[0]?.tick).toBe(151);
    expect(result.lastTick?.tick).toBe(250);
    expect(result).toMatchObject({
      successfulTicks: 250,
      failedTicks: 0,
      attemptedCount: 250,
      renewedCount: 250,
      failedCount: 0,
    });
    // onTick still fires once per tick, and executeTick sees every tick number.
    expect(seenTicks).toHaveLength(250);
    expect(seenTicks[0]).toBe(1);
    expect(seenTicks[249]).toBe(250);
    expect(heartbeat.mock.calls[0]?.[0]?.tick).toBe(1);
    expect(heartbeat.mock.calls[249]?.[0]?.tick).toBe(250);
  });
});
