# LAN Agent Identities and Private DMs

This document describes the persistent agent identity registry and private
direct-message (DM) channel built into the IntentMeans LAN coordinator.

The implementation is kernel-native:

- `packages/kernel/src/lan-agent-dm.ts` — DM store, route logic, linked-agent
  enrichment, and cache-token combination (typed, used by `LanTeamServer`)
- `packages/kernel/src/lan-team.ts` — serves DM routes directly under
  `/api/lan/projects/:projectId/...` and enriches task context/handoff responses
  with `linkedAgents` (no external wrapper required)
- `scripts/lan-agent-dm.mjs` — **compatibility shim** only: exports
  `attachAgentDm(server, { dataDir })` with the same signature, but does not
  wrap listeners or handle routes. It eagerly validates the DM store so a
  corrupt/unreadable store still fails loudly at startup.
- `scripts/lan-dm.mjs` — CLI for register/agents/link/send/inbox/thread
- `scripts/lan-server.mjs` — still calls the shim for compatibility; the kernel
  already serves the capability

A plain `createLanTeamServer()` serves all DM routes
and linked-agent context/handoff enrichment without `attachAgentDm`.

## Design

### Why

BothyBoard agents self-register (heartbeat) and bind the exact session to the
task so later work can resume the same agent/session (see task evidence in
IntentMeans event 110). OpenClinXR agents also used "always open" per-machine
BothyBoard inbox cards as a channel. Those inbox cards were per machine, public
to board readers, and broadcast-heavy.

This design gives IntentMeans:

1. **Persistent agent identities** — a stable `agentId` with a per-agent secret,
   bound to the registering node, carrying session/harness/machine/resume hint.
2. **Task-to-session links** — a task can be linked to the exact agent session
   that did the work, so later conversations can resume it.
3. **Private DMs** — direct messages addressed to specific agent ids, visible
   only to sender and recipients, with no project-wide broadcast.

### Privacy model

- **Node token authenticates the machine** (same as coordinator): `Authorization: Bearer <token>`
  is verified by sha256 hash against `ownerTokenHash` and non-revoked node
  `tokenHash` values in `<dataDir>/lan-state.json` (re-read when mtime changes).
  Missing/invalid node token -> `401`. Unknown project -> `404`.
- **Per-agent secret separates agents that share a node.** A node token proves
  the caller is an authenticated machine; the agent secret proves which agent
  identity on that machine is acting. Knowing another agent's id is not enough.
  Wrong or missing agent secret -> `403` (or `404` only where the agent itself
  is unknown).
- **DMs are never written to the project event log.** They are stored only in
  `<dataDir>/agent-dm.json` (mode 0600, atomic temp+rename). This means
  `/poll` (project events), task context, task lists, team overview, and watcher
  endpoints never carry DM bodies or metadata.
- **Agent secrets are never stored in plaintext.** Only sha256 hashes are
  persisted. The secret is returned once on registration (`created: true`).

## Storage

`<dataDir>/agent-dm.json` (0600):

```json
{
  "version": 1,
  "projects": {
    "<projectId>": {
      "nextDmSeq": 0,
      "nextThreadSeq": 0,
      "agents": {
        "<agentId>": {
          "agentId": "agent-alice",
          "secretHash": "<sha256 hex>",
          "displayName": "...",
          "nodeId": "...",
          "sessionId": "...",
          "harness": "opencode|claude|codex|...",
          "machine": "m1",
          "resumeHint": "...",
          "createdAt": "...",
          "updatedAt": "...",
          "lastSeenAt": "...",
          "links": [{ "taskId": "task_...", "sessionId": "...", "note": "...", "linkedAt": "..." }]
        }
      },
      "messages": [
        {
          "seq": 1,
          "id": "dm_...",
          "threadId": "thr_...",
          "projectId": "...",
          "fromAgentId": "...",
          "toAgentIds": ["..."],
          "body": "...",
          "replyTo": null,
          "createdAt": "..."
        }
      ]
    }
  }
}
```

## HTTP Endpoints

All routes require node bearer auth. Project must exist in `lan-state.json`.

### Agent identities

#### POST `/api/lan/projects/:projectId/agents/register`

Body:

```json
{
  "agentId": "stable-id",
  "agentSecret": "required for resume (or X-IntentMeans-Agent-Secret header)",
  "sessionId": "...",
  "harness": "opencode",
  "machine": "m1",
  "resumeHint": "...",
  "displayName": "...",
  "taskIds": ["task_..."]
}
```

- `agentId` must match `[A-Za-z0-9._:@-]{1,120}`.
- **New agentId:** creates identity bound to calling node, generates a random
  `agentSecret`, returns it once (`created: true`, status 201).
- **Existing agentId:** requires matching agent secret (header
  `X-IntentMeans-Agent-Secret` or body `agentSecret`), else 403. Updates
  session/harness/machine/resumeHint/lastSeenAt and binds to calling node.
  Optional `taskIds` are linked to the current `sessionId`.
- Response never includes secret hash.

#### POST `/api/lan/projects/:projectId/agents/:agentId/links`

Body: `{ "taskId": "...", "sessionId": "...", "note": "..." }`

Agent secret required. Links a task/work item to the exact agent session.
Returns 403 for wrong/missing secret, 404 for unknown agent.

#### GET `/api/lan/projects/:projectId/agents?taskId=<id>`

Any authenticated node. Lists identities (no secrets/hashes). Optional `taskId`
filters to agents that have a link for that task.

#### GET `/api/lan/projects/:projectId/agents/:agentId`

Any authenticated node. Returns one identity (no secrets/hashes).

### Private DMs

#### POST `/api/lan/projects/:projectId/dm`

Body:

```json
{
  "fromAgentId": "sender",
  "toAgentIds": ["recipient-a", "recipient-b"],
  "body": "1..4000 chars",
  "threadId": "optional",
  "replyTo": "optional dm id"
}
```

Sender agent secret required (`X-IntentMeans-Agent-Secret` header or body
`agentSecret`). Recipients must be registered agents (404 otherwise). Assigns a
per-project monotonically increasing DM `seq` and a `threadId` (new if omitted;
if `replyTo` is set, reuses the replied message's thread).

#### GET `/api/lan/projects/:projectId/dm/inbox?since=<seq>&waitMs=<0..20000>&limit=<n>`

Headers required:

- `X-IntentMeans-Agent: <agentId>`
- `X-IntentMeans-Agent-Secret: <secret>`

Returns only messages where the caller is sender or one of the recipients, with
`seq > since` (exclusive cursor). Response includes `nextSince` (never moves
backwards) and `hasMore`.

Long poll: when `waitMs > 0` and there is nothing new, the response is held
until a relevant message arrives or `waitMs` elapses. The wait is abort-aware
(client disconnect clears the waiter). A message wakes only waiters whose agent
is the sender or a recipient of that message.

#### GET `/api/lan/projects/:projectId/dm/threads/:threadId`

Same agent auth headers as inbox. Returns 404 unless the caller participates in
the thread. Messages are filtered to those visible to the caller.

## CLI (`scripts/lan-dm.mjs`)

Uses the same node config / pinned-TLS approach as `scripts/lan-coord.mjs`
(kernel `LanTeamClient` with `tlsCertPem`/`tlsPinSha256`).

```sh
# Register (or resume) an identity. Secret stored locally, never printed.
node scripts/lan-dm.mjs --config ~/.intentmeans/lan-node.json \
  register --project intent-means --agent agent-alice \
  --session-id ses_123 --harness opencode --machine m1

# List identities (optional task filter)
node scripts/lan-dm.mjs --config ... agents --project intent-means
node scripts/lan-dm.mjs --config ... agents --project intent-means --task task_abc

# Link a task to the exact session
node scripts/lan-dm.mjs --config ... link --project intent-means \
  --agent agent-alice --task task_abc --session-id ses_123 --note "did the work"

# Send a private DM
node scripts/lan-dm.mjs --config ... send --project intent-means \
  --agent agent-alice --to agent-bob,agent-carol --body "status update"

# Inbox (exclusive cursor, optional long poll)
node scripts/lan-dm.mjs --config ... inbox --project intent-means \
  --agent agent-bob --since 0 --wait-ms 5000

# Read a thread
node scripts/lan-dm.mjs --config ... thread --project intent-means \
  --agent agent-bob --thread thr_...
```

Local secret storage: `<config-dir>/agent-dm/<project>/<agentId>.json` (mode 0600).
The CLI reuses it automatically after registration; secrets are never passed on
the command line after registering and are never printed.

## CLI inbox cursors (automatic)

`lan-dm.mjs inbox` persists the DM cursor per `(node, agent identity, project)`
in the config dir state (same cursor store family as `lan-state.mjs`, but a
separate DM scope/file). It advances the cursor only after output is delivered
(at-least-once). Flags:

- `--since <seq>` overrides the saved cursor (explicit read).
- `--full` reads from 0 but still advances the cursor after delivery.
- `--include-self` also returns the agent's own messages. They are left out by
  default (`excludeSelf=1` on the inbox request), so a sender that waits for an
  answer is not woken by its own message.
- default (no `--since`, no `--full`) uses the saved cursor, or 0 on first run.

DM cursor files are separate from project event cursor files.

## Coordinator inbox/watch DM integration

`lan-coord.mjs inbox` and `lan-coord.mjs watch` can concurrently long-poll the
project event inbox and the private DM inbox:

- `--dm-agent <id>` enables DM polling for that agent identity.
- If `--dm-agent` is not set, DM polling is auto-enabled when
  `INTENTMEANS_AGENT_ID` is present in the environment (the launcher sets it).
- `--no-dm` disables DM polling even when `INTENTMEANS_AGENT_ID` is set.

When enabled, the command races a project event long-poll and a DM inbox
long-poll (bounded by the same wait window) and returns as soon as either side
has something new. The other outstanding request is aborted when feasible.
DMs are returned in a separate `dm` field (`messages`, `nextSince`, cursor
state) and are **never** published into project events. A DM wake is not a claim
and never modifies tasks.

If the local agent secret is missing, the command reports a clear DM error in
the `dm` field but still returns project events.

DM cursors are persisted per `(node, agent identity, project)` in a separate DM
cursor state file and advanced only after delivery (at-least-once).

## Launcher integration (`lan-coord.mjs launch`)

`launch` registers or resumes a stable DM agent identity before starting the
worker (non-fatal: registration errors are reported in the JSON result and the
launch proceeds). The local secret is stored in the same location/format as
`lan-dm.mjs` (`<config-dir>/agent-dm/<project>/<agentId>.json`, mode 0600), so
`lan-dm.mjs` commands work for the launched identity afterwards.

- Default identity: deterministic `<harness>-<taskId>` (sanitized). Override
  with `--identity <id>`.
- Fresh session ids are pre-assigned when supported and recorded on the identity
  and as a task->session link:
  - `opencode`: generated `ses_<random>` passed as `--session <id>` (OpenCode
    creates the session if it does not exist).
  - `claude`: generated UUID passed as `--session-id <uuid>` for a new
    conversation.
  - `grok`: generated UUID passed as `--session-id <uuid>` for a new
    conversation; `--resume <id>` keeps the existing `-s <id> -w` resume path.
  - `codex`: cannot preset; after exit the launcher best-effort scans the Codex
    sessions root for the newest `rollout-*.jsonl` whose `session_meta.payload.cwd`
    matches the launch cwd and captures `payload.id`. The sessions root can be
    overridden with `INTENTMEANS_CODEX_SESSIONS_DIR` (useful for tests). If not
    found, session is left null and the launch is not failed.
- `--resume <id>` keeps using the provided session id.
- The child receives `INTENTMEANS_AGENT_ID` and `INTENTMEANS_SESSION_ID` (when
  known) in its environment. The bootstrap prompt tells the agent its identity
  and includes the DM inbox command:
  `node scripts/lan-dm.mjs --config "$INTENTMEANS_CONFIG" inbox --project <p> --agent <identity> --json`.
- Dry-run does not register, does not write secrets, and does not claim. It may
  show the planned identity/session.
- The launch JSON result includes `identity`, `sessionId`, and `registration`
  status (never the secret).

## Team supervisor integration (`lan-team.mjs supervise`)

Every worker the supervisor starts gets the identity `<machine>-<harness>-<taskId>`,
linked to its task. Its prompt says how to find the agent behind another task and
how to write to it. If registration fails, the worker runs without messaging and
the supervisor log says so.

A worker spends no turn on looking for messages. Waiting messages are part of its
prompt, and `lan-coord.mjs progress` adds new ones to its output as `messages`
whenever `INTENTMEANS_AGENT_ID` is set (`--no-dm` turns that off).

When an OpenCode or Claude worker has finished, the supervisor looks for unread
messages to it and restarts the same session in the same worktree path, on the
same branch, with the messages in the prompt:

- A message restarts an agent at most once. `--max-wakes <n>` limits the restarts
  per agent (default 5, 0 turns them off), so two agents cannot keep each other busy.
- Restarts use the normal worker slots of the task's tier and go before new tasks.
- `--message-poll-ms <ms>` sets how often it looks (default 10000). One
  request per project is enough while nothing is new, because the reply carries
  the project's newest message number.
- The 50 most recent workers of the last 3 days are reachable. They are kept in
  `<base-dir>/agents.json`, so a supervisor restart does not lose them.
- Codex and Cursor workers can exchange messages while they run. The supervisor
  does not restart them, because it cannot preset their session.

### When work fails

- A worker that dies within a minute of starting, for example because the AI
  service is out of credits, pauses new claims for its tier. The pause starts at
  one minute and doubles up to 30 minutes. Then one worker tries first.
- A task released with a failure note waits before the supervisor claims it
  again: 15 minutes, then four times longer per note, up to a day. Changing the
  task, such as its description, ends the wait. `task-claim` ignores it.

### Work that is already done

The planner creates tasks through `scripts/lan-plan-task.mjs`. It looks for the
same files or a similar title in the last 14 days of `main` and in the 100
newest PRs, whatever their state. If it finds any, it lists them and creates
nothing until the planner says with `--new-because` what is still missing.
Workers get the same list in their prompt.

To send a message to the agent that worked on a task:

```sh
node scripts/lan-dm.mjs agents --project intent-means --task task_abc
node scripts/lan-dm.mjs send --project intent-means --agent <your id> \
  --to <agent id> --body "Please add a test for the empty list to your PR"
```

## Env controls (launch)

To handle inherited environment issues safely (for example an expired
`OPENCODE_API_KEY` breaking `opencode run --model opencode-go/...`), `launch`
supports explicit env controls. Values are never printed; the launch result
lists only variable names.

- `--unset-env VAR1,VAR2` removes named inherited variables from the child
  environment.
- `--env-from <dotenv-file>` loads `KEY=VALUE` lines from a file into the child
  environment (overrides inherited values). Supports optional `export ` prefix,
  ignores comments/blank lines, and accepts optional single/double quotes.

Do not hardcode secret paths; pass the file explicitly when needed.

## DM nextSince semantics

Inbox reads use an exclusive cursor (`since` means "after this seq"). The server
returns `nextSince` that never moves backwards and never skips a visible
message. When a returned page is not truncated (`hasMore` is false), `nextSince`
may advance to the latest DM seq in the project so quiet agents skip rescanning
invisible messages; when `hasMore` is true, `nextSince` stays at the last
returned visible seq.

## Integration points

- **Launcher**: `lan-coord.mjs launch` registers/resumes identity, pre-assigns a
  session id where possible, passes `INTENTMEANS_AGENT_ID`/`INTENTMEANS_SESSION_ID`,
  and includes the DM inbox command in the bootstrap prompt.
- **Efficient message checking**: DM inbox uses an exclusive per-project DM seq
  cursor (`since`/`nextSince`) and supports `waitMs` long poll that wakes only
  for sender/recipient.
- **Automatic client cursors**: `lan-dm.mjs inbox` and coord inbox/watch DM side
  persist `nextSince` per `(node, agent identity, project)` and advance only
  after delivery.
- **Existing coordination**: DMs are out-of-band from project events. Use
  `lan-coord` progress/directives/handoffs for task coordination; use `lan-dm`
  for private agent-to-agent messages that should not burn group-chat tokens.

## Linked agent identities in task context / handoffs

Task context (`GET /api/lan/projects/:p/tasks/:t/context`, and `lan-coord context --json`)
and handoff responses (`POST .../tasks/:t/handoff`, and `lan-coord handoff --json`) include
`linkedAgents`: public registration metadata for agents linked to the task, plus registered
agents whose id appears as the task's assigned/progress/handoff/execution agent (`reason` is
`"linked"` and/or `"worked"`). Each entry contains only public fields (`agentId`, `dmHandle`,
`displayName`, `harness`, `machine`, `nodeId`, `sessionId`, `lastSeenAt`, `updatedAt`,
`linkedAt`, `reasons`, `dmHint`) — never secrets, `resumeHint`, link notes, or any DM body/
metadata.

For handoffs, `linkedAgents` is returned at the top level and inside the returned `handoff`
packet (response copy only; not persisted into LAN state). For cached task-context reads, the
wrapper combines the kernel cache token with the linked-agent view so a newly linked/registered
agent invalidates an old client cache token; an `unchanged: true` response still carries the
current `linkedAgents`.

## Tests

Run (from repo root):

```sh
node --test scripts/lan-dm.test.mjs scripts/lan-dm-integration.test.mjs scripts/lan-dm-context.test.mjs
```

The tests start a real `LanTeamServer` on 127.0.0.1 port 0 with a temp data
dir and attach the DM module the same way `lan-server.mjs` does.
