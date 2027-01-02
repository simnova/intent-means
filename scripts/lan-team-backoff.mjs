/**
 * Stops the supervisor from claiming and releasing tasks in a tight loop.
 *
 * When OpenCode ran out of credits, every worker died about 7 seconds after its
 * claim. The task went back to the queue and was claimed again at the next
 * tick, more than 18,000 times in 20 hours.
 */

/** A worker that dies sooner than this never got to work on its task. */
const QUICK_EXIT_MS = 60_000;
const FIRST_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 30 * 60_000;
const FIRST_TASK_WAIT_MS = 15 * 60_000;
const MAX_TASK_WAIT_MS = 24 * 60 * 60_000;

/**
 * Pauses claiming for one worker pool after its workers die at once. Each
 * further failure doubles the pause. After a pause one worker tries first.
 */
export class LaunchBackoff {
  #failures = 0;
  #pausedUntilMs = 0;
  #lastFailureAtMs = 0;

  /** Returns the pause in ms, or 0 when the failure belongs to one already counted. */
  failed({ startedAtMs, nowMs }) {
    if (this.#failures > 0 && startedAtMs <= this.#lastFailureAtMs) return 0;
    this.#failures += 1;
    this.#lastFailureAtMs = nowMs;
    const pauseMs = Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (this.#failures - 1));
    this.#pausedUntilMs = nowMs + pauseMs;
    return pauseMs;
  }

  worked() {
    this.#failures = 0;
    this.#pausedUntilMs = 0;
  }

  /** How many workers of this pool may run now, out of `target`. */
  limit(target, nowMs) {
    if (nowMs < this.#pausedUntilMs) return 0;
    return this.#failures > 0 ? Math.min(1, target) : target;
  }

  status(nowMs) {
    return {
      quickFailures: this.#failures,
      pausedUntil: nowMs < this.#pausedUntilMs ? new Date(this.#pausedUntilMs).toISOString() : null,
    };
  }
}

/** True when a worker ended too soon to have tried its task. */
export function isQuickExit({ exitCode, startedAtMs, nowMs }) {
  return exitCode !== 0 && nowMs - startedAtMs < QUICK_EXIT_MS;
}

/**
 * When a task that came back with a failure note may be claimed again: 15
 * minutes after the first note, then four times longer per note, up to a day.
 * Any later change to the task, such as a new description, lifts the wait.
 */
export function taskRetryAtMs(task) {
  const notes = Array.isArray(task?.failedApproaches) ? task.failedApproaches : [];
  const failedAtMs = Date.parse(notes.at(-1)?.createdAt ?? '');
  if (!Number.isFinite(failedAtMs)) return 0;
  if (Date.parse(task.updatedAt ?? '') > failedAtMs) return 0;
  return failedAtMs + Math.min(MAX_TASK_WAIT_MS, FIRST_TASK_WAIT_MS * 4 ** (notes.length - 1));
}
