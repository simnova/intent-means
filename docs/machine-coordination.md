# Machine coordination & cleanup

IntentMeans coordinates heavy work on one machine with filesystem slot
pools, an exclusive still-state quiesce, an optional lightweight capacity
snapshot on LAN heartbeats, and conservative, backup-verified worktree
cleanup. Everything is machine-local: coordination files live under one
lock root and are claimed atomically on the local filesystem, never over a
network filesystem.

## Architecture

The kernel implementation is `packages/kernel/src/machine-coordinator.ts`
(slot pools, quiesce, status/capacity); worktree cleanup lives in
`packages/kernel/src/worktree-cleanup.ts`. The CLI is
`scripts/machine-coord.mjs` (`machine:run`, `machine:quiesce`,
`machine:status`, `machine:cleanup`, `machine:protect`, `machine:snippet`).

Lock-root resolution, in order:

1. Explicit `--lock-root` / `lockRoot` option.
2. `$INTENTMEANS_LOCK_ROOT`.
3. OpenClinXR interop: `$OPENCLINXR_LOCK_ROOT`, else an existing
   `~/.openclinxr/locks` directory.
4. `~/.intentmeans/locks`.

`--no-openclinxr-interop` skips step 3. Layout under the root:

```text
<lock-root>/
  heavy/slot-0.json          holder: pid, hostname, startedAt, cwd, label, token, expiresAt?
  heavy/queue/<ms>-<pid>-<uuid>.json
  blender/  gpu/  browser-capture/  xr-headset/  ...   (one directory per pool)
  quiesce/active.json        holder: pid, hostname, label, token, state, pools, expiresAt?
  quiesce/queue/<ticket>.json
  usage.jsonl                append-only slot usage log
```

Claims are published with a hard link (`linkSync`), so exactly one process
wins each `slot-<index>.json`. Waiters take FIFO queue tickets; only the
head ticket may claim a free slot. Holders whose PID is dead, whose lease
expired, or whose file is corrupt beyond a short unreadable grace window
(10s default, so a half-written file is not stolen) are reclaimed, and
release only ever deletes a file whose token still matches the releaser's
token, so a stale holder can never delete a successor's claim.

Built-in pool sizes are `heavy: 2`, `blender: 2`, `gpu: 1`,
`browser-capture: 1`, and `xr-headset: 1`; unknown pools default to 1.
`xr-headset` is exclusive (size 1) for a USB-connected XR headset (e.g. a
Meta Quest 3 over ADB) so validation and XR perf runs never contend for the
one headset; `withQuiesce` drains and barrier-holds it along with the other
default pools. Sizes can be overridden
per pool with `INTENTMEANS_SLOTS_<POOL>` (or the OpenClinXR
`OPENCLINXR_SLOTS_<POOL>`) environment variables, or the `poolSizes`
option.

A running slot also protects its own process tree: `withMachineSlot` sets
`INTENTMEANS_SLOT_HELD_<POOL>=1` (plus `OPENCLINXR_HEAVY_SLOT_HELD=1` for
`heavy`, and capped `TURBO_CONCURRENCY` / `CELLIX_VITEST_MAX_WORKERS` /
`VITEST_MAX_WORKERS` job widths for `heavy`) in the environment, and
nested acquisitions in the same process (or in a child that inherited the
marker) are reentrant instead of deadlocking against themselves.

## OpenClinXR interop

IntentMeans deliberately speaks the same on-disk protocol as OpenClinXR so
both toolchains can share one machine safely:

- Same lock root (`~/.openclinxr/locks` when it already exists, or
  `$OPENCLINXR_LOCK_ROOT`), same `<pool>/slot-<n>.json` holder files with
  the same fields, same FIFO queue tickets.
- An IntentMeans slot respects a pre-existing OpenClinXR holder (live PID)
  and reclaims it only when dead/expired; OpenClinXR does the symmetric
  thing.
- Pool sizes honour `OPENCLINXR_SLOTS_<POOL>` as well as
  `INTENTMEANS_SLOTS_<POOL>`.
- `heavy` slot-holders set `OPENCLINXR_HEAVY_SLOT_HELD=1` so OpenClinXR
  children recognise the slot as held, and vice versa.

Pass `--no-openclinxr-interop` (or `interopOpenClinXR: false`) to stay on
the IntentMeans-local root (`~/.intentmeans/locks`) when testing or when
the machine must not touch the shared OpenClinXR state.

## Exclusive still-state quiesce

`withQuiesce` / `quiesce` produces a moment when the machine is
exclusively yours — the state benchmarks and measurements actually need:

1. The requester takes a FIFO ticket in the quiesce queue, then publishes
   `quiesce/active.json` in the `draining` state with a lease TTL
   (default 10 minutes, overridable with `--ttl-ms`). The TTL is a
   renewed lease, not a maximum run time: while draining and while
   active, the holder renews `expiresAt` in `active.json` at a fraction
   of the TTL (only while its token still matches), so a still-running
   holder stays exclusive past the original TTL. Expiry remains crash
   and hang protection — if the holder dies or stops renewing, the lease
   expires and can be reclaimed. An explicit absolute `expiresAt` stays
   a hard deadline and is not renewed.
2. New slot admissions block: a pool waiter that sees a live quiesce
   (without the holder's bypass token) does not claim a slot.
3. The quiescer drains: it waits (bounded by `--drain-timeout-ms`, default
   30s) until every currently running job finishes, then claims every
   slot of every pool as barrier claims labelled `quiesce:<label>`.
4. The holder flips to `active`. Only the quiescer's own token
   (`INTENTMEANS_QUIESCE_HELD`, propagated to child processes) may run
   inside the still state; everyone else keeps waiting.
5. Release removes the barrier claims and `active.json` (token-verified),
   and queued jobs resume in ticket order. Two quiesce requests serialise
   through the queue. Expired or dead-PID holders are reclaimed the same
   way as stale slot holders, and a failed drain releases its barrier
   claims without touching foreign holders. If `active.json` no longer
   carries the holder's token, or the lease already expired before the
   renewal timer ran (sleep or stall), renewal stops and the holder reports
   the loss once on stderr instead of overwriting the file.

## CLI

```bash
# Run one command inside a heavy slot (exit code is propagated).
node scripts/machine-coord.mjs run --pool heavy --label build -- -- turbo build

# Exclusive slot for a USB-connected XR headset (e.g. Meta Quest 3 over ADB
# validation or XR perf runs).
node scripts/machine-coord.mjs run --pool xr-headset --label quest3-validation -- <command>

# Still-state run for benchmarks.
node scripts/machine-coord.mjs quiesce --label perf --drain-timeout-ms 60000 -- ./bench.sh

# Who is using the machine? (add --json for machine-readable output)
node scripts/machine-coord.mjs status
node scripts/machine-coord.mjs status --lock-root /path/to/locks --json

# Worktree cleanup: dry run by default, --apply to actually remove.
node scripts/machine-coord.mjs cleanup --root ~/worktrees --lock-root /path/to/locks --json
node scripts/machine-coord.mjs cleanup --root ~/worktrees --apply

# Persistent protected worktrees (default ~/.intentmeans/protected-worktrees.json,
# or --protected-file / $INTENTMEANS_PROTECTED_WORKTREES_FILE). Cleanup always
# merges this list and fails safe (exits non-zero, removes nothing) if it is corrupt.
node scripts/machine-coord.mjs protect add ~/worktrees/long-lived-server
node scripts/machine-coord.mjs protect list --json
node scripts/machine-coord.mjs protect remove ~/worktrees/long-lived-server

# Integration snippets for agent instruction files (print-only).
node scripts/machine-coord.mjs snippet
node scripts/machine-coord.mjs snippet --agent codex
```

Equivalent pnpm scripts: `machine:run`, `machine:quiesce`,
`machine:status`, `machine:cleanup`, `machine:protect`, `machine:snippet` (append flags after
`--`, e.g. `pnpm machine:status -- --lock-root …`; for `run`/`quiesce` the
command itself follows the CLI's `--`).

With `--json`, `run`/`quiesce` capture the child output and print one JSON
result object (`exitCode`, `signal`, `pool`/`label`, `waitedMs`, `heldMs`,
`stdout`, `stderr`, `quiesced`); without `--json` the child inherits stdio.
Slot tokens and holder labels of other processes are never included in
status or capacity output.

### Kernel API

```ts
import {
  addPersistentProtectedPaths,
  cleanupManagedWorktrees,
  readMachineCapacitySnapshot,
  readMachineCoordinatorStatus,
  removePersistentProtectedPaths,
  runCommandWithMachineSlot,
  withMachineSlot,
  withQuiesce,
} from '@intentmeans/kernel';

const locks = { lockRoot: '/path/to/locks' };

await withMachineSlot(
  'heavy',
  'build',
  async () => {
    /* heavy work; nested same-pool calls are reentrant */
  },
  locks,
);

await runCommandWithMachineSlot({
  ...locks,
  pool: 'heavy',
  label: 'turbo',
  command: 'pnpm',
  args: ['build'],
});

await withQuiesce({ ...locks, label: 'perf', drainTimeoutMs: 60_000 }, async () => {
  /* the machine is still: every pool is barrier-held by this quiesce */
});

const status = readMachineCoordinatorStatus(locks);
const capacity = readMachineCapacitySnapshot(locks); // status.capacity

const report = await cleanupManagedWorktrees({
  managedRoots: ['/path/to/worktrees'],
  ...locks,
  dryRun: true, // default; set false (or pass --apply) to remove
});

// Persistent protected paths are loaded and merged automatically by
// scan/cleanup (default ~/.intentmeans/protected-worktrees.json, overridable
// via INTENTMEANS_PROTECTED_WORKTREES_FILE or protectedPathsFile):
addPersistentProtectedPaths(['/path/to/long-lived-worktree']);
removePersistentProtectedPaths(['/path/to/long-lived-worktree']);
```

## Occasional LAN capacity reporting

Capacity is deliberately _occasional_, pushed with a heartbeat the node
was already sending — there is no polling loop and no coordinator-side
probing of other machines.

- `scripts/lan-client.mjs heartbeat --with-capacity [--lock-root <dir>]`
  attaches `readMachineCapacitySnapshot({ lockRoot })` (pool
  sizes/active/waiting, CPU count, 1-minute load, free/total memory, free
  disk, active slot and waiting-job totals, quiesced flag) to the
  heartbeat. `LanTeamClient.heartbeat(agents, { capacity })` is the
  programmatic equivalent; the `{ agents, capacity }` wrapper form works
  too.
- On the server, `capacity` is accepted only as a plain object. It is
  scanned with `assertNoSecretsInReport` exactly like the agents payload
  (secret-bearing strings anywhere in it are rejected with
  `SECRET_DETECTED`), then re-built field-by-field: only the known
  numeric/string/boolean fields and pool entries survive, so extra keys
  cannot smuggle data onto the coordinator.
- The sanitised snapshot is persisted on the node and returned by
  `GET /api/lan/nodes` (each node's `capacity` field). Omitting `capacity`
  is fully backwards-compatible: older clients keep working, and a plain
  heartbeat leaves the node's last reported snapshot in place.
- Snapshots contain no slot tokens, labels, cwds, or credentials — counts
  and machine counters only.

## Conservative, backup-verified cleanup

`cleanup` never guesses. Every candidate worktree under each `--root` is
classified before anything happens:

- `skip-main` — the main working copy (`.git` is a directory).
- `skip-protected` — matches a `--protect` path or a persistent protected
  path (below; overlap either way).
- `skip-active` — a live slot or quiesce holder's cwd is inside it, or a
  live process was detected in it (below).
- `skip-recent` — modified within `--min-age-hours` (default 24).
- `skip-locked` — under `git worktree lock`; the lock reason is reported.
  The lock is checked again before each removal step, and neither
  `--force` nor the recursive-delete fallback overrides it.
- `skip-uncertain` — not a linked worktree, any failed git inspection
  command (the reason names it, e.g. `git-rev-list-failed`), a symlink
  escaping the managed root, a nested linked worktree or populated
  submodule (their state cannot be backed up from the outer worktree), or a
  failed live-process inspection (below: cleanup fails safe rather than
  guessing).

### Live-process detection (fail-safe)

A compute-slot lock is not the only sign a worktree is in use: a
long-lived server started from inside a worktree (even with a relative
script path) may hold no slot at all. Before classifying anything,
cleanup therefore probes live processes once
(`detectLiveProcessWorktreeUsage`, on by default — `checkLiveProcesses:
false` disables it, and `liveProcessProbe` can inject a custom probe for
tests):

- process working directories: `lsof -nP -d cwd -Fn` on macOS (and other
  non-Linux POSIX), or `/proc/<pid>/cwd` + `/proc/<pid>/exe` on Linux;
- process command lines: `ps -eww -o pid=,args=` (verified identical on
  macOS as `pid=,command=`).

The probing process itself (and its probe children) are excluded, other
live processes — servers, shells — are not. A candidate is `skip-active`
when any other live process's cwd is the worktree or inside it
(`Live process active in worktree (pid …: cwd)`), or when its command
line/executable references the worktree path with a proper path boundary
(`/foo/bar` does not match `/foo/bar2`)
(`Live process executing from worktree (pid …)`).

This probe is **fail-safe**: if either the cwd probe or the `ps` probe
cannot run (binary missing, failing exit with no output, or an injected
probe reporting `{ ok: false, error }`), no candidate is classified
`removable-clean` or `removable-after-backup`. Candidates that are not
already `skip-main`/`skip-protected` (or otherwise uncertain) become
`skip-uncertain` with a "Live process inspection failed … cleanup failed
safe" reason, and a warning is added to the report.

### Persistent protected paths

Important worktrees (long-lived servers, research checkouts) can be
protected once instead of passing `--protect` on every run. The default
file is `~/.intentmeans/protected-worktrees.json`, overridable with
`$INTENTMEANS_PROTECTED_WORKTREES_FILE`, the kernel `protectedPathsFile`
option, or the CLI `--protected-file <path>` flag (on both `cleanup` and
`protect`). The file is `{ "version": 1, "paths": [...] }` with resolved,
deduplicated absolute paths, written atomically (temp file + rename):

```bash
node scripts/machine-coord.mjs protect add ~/worktrees/long-lived-server
node scripts/machine-coord.mjs protect list [--protected-file <path>] [--json]
node scripts/machine-coord.mjs protect remove <path> [--protected-file <path>] [--json]
```

Kernel equivalents: `resolveProtectedWorktreesFile`,
`readPersistentProtectedPaths`, `addPersistentProtectedPaths`, and
`removePersistentProtectedPaths`. A missing file simply means no
persistent protections. A file that exists but is unreadable or has
invalid JSON/schema is **an error, never silently ignored**:
`readPersistentProtectedPaths` and friends throw, and
`scanManagedWorktrees`/`cleanupManagedWorktrees` throw before
classifying or removing anything, so the CLI exits non-zero and deletes
nothing.

- `removable-clean` — linked worktree, clean, head covered by a
  remote/main/master ref, and nothing to back up. It is inspected again just
  before removal and becomes `skip-uncertain` if it has changed.
- `removable-after-backup` — has any of:
  - unpushed commits, or uncommitted/staged changes;
  - untracked files (`untracked-files`), listed individually whatever
    `status.showUntrackedFiles` says;
  - ignored files such as `.env.local` (`ignored-files`);
  - tracked files marked skip-worktree or assume-unchanged, whose edits git
    does not report (`tracked-files-hidden-from-status`);
  - untracked or modified non-regenerable assets (`.glb`, `.gltf`,
    `.blend`, `.fbx`, `.usd`/`.usdz`, `.onnx`, `.pt`/`.pth`,
    `.safetensors`, `.ckpt`, `.gguf`, `.mp4`, `.mov`, `.exr`, `.hdr`,
    `.sqlite`, `.db`; extendable via kernel `preserveExtensions`).

Ignored files under regenerable output directories (`node_modules`, `.next`,
`dist`, `build`, `.turbo`, `coverage`, `target`, `__pycache__`, `.venv`,
`.cache`, `.parcel-cache`) are **never backed up**. Untracked files that git
does not ignore are backed up, except under dependency and cache directories
(`node_modules`, `.venv`, `__pycache__`, `.next`, `.turbo`, `.cache`,
`.parcel-cache`); the dry run names those in the reasons. A directory name such
as `build` or `target` is not treated as regenerable when git tracks files
inside it, so new source files beside tracked ones are backed up; dependency
and cache directory names stay regenerable even in that case.

Removal is opt-in: cleanup is a dry run unless `--apply` is passed (kernel
`dryRun: false`). `removable-after-backup` entries are removed only after
a backup under `--backup-root` (default `~/.intentmeans/worktree-backups`,
never inside the worktree itself) has been created **and verified**. It
contains:

- `repo.bundle`, when there are unpushed commits;
- `uncommitted.patch` / `staged.patch`, when dirty (tracked changes only);
- `preserved/`, byte-for-byte copies of the files listed above;
- `manifest.json`, with the SHA-256, byte count and original mode of each
  file. Symlinks are listed under `symlinks` with their target and are never
  followed.

Backups can contain secrets, so directories are `0700` and files `0600`.
File contents are never printed; reports and the manifest hold paths only.
Backups are not pruned automatically.

Verification re-checks the manifest against disk, runs `git bundle verify`,
then inspects the live worktree again: every file that needs backing up must
be in the manifest with a matching hash. If a file is missing or changed
during the backup, the entry becomes `skip-backup-failed` and the worktree is
left untouched. Removal uses `git worktree remove`, then `--force`, then a
plain recursive delete plus `git worktree prune`. The same live-worktree check
runs again before each of those steps, so a later write stops the removal and
the entry becomes `skip-uncertain`.

## Integration snippets (Claude, Antigravity, Codex, OpenCode)

`node scripts/machine-coord.mjs snippet [--agent claude|antigravity|codex|opencode|all]`
prints copy-pasteable project-instruction snippets. It only prints text —
it never modifies global agent configuration (`~/.claude`, `~/.codex`,
`~/.gemini`, `~/.opencode`); paste the snippet into the project's own
instruction file (`CLAUDE.md` for Claude, the project's Antigravity rules
or GEMINI instructions, `AGENTS.md` for Codex and OpenCode).

Core guidance in every snippet:

```markdown
# Machine coordination (IntentMeans)

This machine is shared. Coordinate heavy work through the machine slot
pools instead of running unbounded parallel jobs:

- Wrap heavy commands in a slot:
  `node scripts/machine-coord.mjs run --pool heavy --label "<short-label>" -- <command>`
- Pools: `heavy`, `blender`, `gpu`, `browser-capture`, `xr-headset`.
  Slot-held child processes get capped `TURBO_CONCURRENCY` / vitest worker
  counts.
- For a USB-connected XR headset (e.g. Meta Quest 3 over ADB validation or
  XR perf runs), use the exclusive `xr-headset` pool:
  `node scripts/machine-coord.mjs run --pool xr-headset --label "<short-label>" -- <command>`
- Before benchmarks or measurements that need a still machine, quiesce:
  `node scripts/machine-coord.mjs quiesce --label "<label>" --drain-timeout-ms 60000 -- <command>`
  Quiesce drains running jobs, holds every pool, and releases afterwards.
- Check who is using the machine first:
  `node scripts/machine-coord.mjs status --json`
- Worktree cleanup is dry-run by default and backup-verified with
  `--apply`; never delete worktrees by hand:
  `node scripts/machine-coord.mjs cleanup --root <managed-dir> --json`
- In TypeScript, prefer `withMachineSlot` / `withQuiesce` /
  `runCommandWithMachineSlot` from `@intentmeans/kernel`.
```
