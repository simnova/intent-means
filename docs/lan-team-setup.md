# IntentMeans LAN team setup

Coordinate coding agents on two Macs over your home / office LAN — no cloud
relay, no public port, and no shared credentials. One Mac hosts a small
durable coordinator; the other joins by exchanging a short-lived pairing
code for its own per-node credential that only ever lives on that Mac.

Typical setup below: **M1 Mac = host (coordinator)**, **M4 MacBook Pro =
worker node**. Swap the roles if you prefer; the commands are identical.

## How it works

- The coordinator (`scripts/lan-server.mjs serve`) stores durable state
  (projects, nodes, claims, tasks, events) in a data directory. On first
  boot it creates `owner-token.txt` (mode `0600`) there — that file **is**
  the owner credential, never printed to the terminal.
- A worker joins with a pairing code that lives for a few minutes and can
  be redeemed **exactly once** (`scripts/lan-join.mjs`). Joining detects the
  locally installed coding agents and exchanges the code for a per-machine
  `agent-worker` credential saved to `~/.intentmeans/lan-node.json`
  (directory `0700`, file `0600`). The credential value is never printed.
- Workers then use `scripts/lan-client.mjs` to heartbeat, claim files,
  publish updates, poll events, and propose intents. Claim conflicts return
  `409`; stale claim/intent versions conflict on optimistic concurrency.
- Agent discovery only checks that a CLI binary exists, that a
  credential/config file exists and is non-empty, and top-level JSON key
  names. **Credential values are never read into reports or transmitted.**

## Prerequisites (both Macs)

- This repository checked out (same branch/build on both machines is ideal).
- Node.js ≥ 26. Build the kernel once per checkout:

  ```bash
  pnpm install
  pnpm --filter @intentmeans/kernel build
  ```

- Both Macs on the same private LAN/VLAN. Treat the LAN as the trust
  boundary: the coordinator refuses non-loopback binds that are not
  private (RFC 1918 / link-local / ULA) addresses.

## Host setup (M1 Mac)

1. Start the coordinator on the LAN:

   ```bash
   node scripts/lan-server.mjs serve --lan --port 4310 \
     --data-dir ~/.intentmeans/lan-data \
     --projects openclinxr,opencloudxr,intent-means
   ```

   Default bind without `--lan` is `127.0.0.1` (host-local use only). With
   `--lan` it binds `0.0.0.0`, seeds the listed projects idempotently, and
   prints the listening URL plus detected LAN IPv4 address(es), e.g.:

   ```text
   IntentMeans LAN team server listening on http://127.0.0.1:4310
   LAN address(es):
     http://192.168.1.42:4310
   ```

   To bind one specific address instead, use `--host <private-ip>` (with or
   without `--lan`). Press Ctrl-C (SIGINT/SIGTERM) to stop cleanly; state
   survives restarts in `--data-dir`.

2. Create a pairing code for the worker (valid 5 minutes by default):

   ```bash
   node scripts/lan-server.mjs pair create \
     --server http://127.0.0.1:4310 \
     --advertise-url http://192.168.1.42:4310 \
     --data-dir ~/.intentmeans/lan-data \
     --ttl 300
   ```

   It prints the expiry and a ready-to-copy join command. Add `--json` for
   machine-readable output (`code`, `expiresAt`, `joinCommand`).

3. Inspect the team from the host at any time:

   ```bash
   node scripts/lan-server.mjs nodes  --data-dir ~/.intentmeans/lan-data
   node scripts/lan-server.mjs status --data-dir ~/.intentmeans/lan-data
   ```

## Join from the worker (M4 MacBook Pro)

Run the join command printed on the host (same LAN, within the TTL):

```bash
node scripts/lan-join.mjs \
  --server http://192.168.1.42:4310 \
  --code <CODE> \
  --name m4-macbook-pro
```

This detects local agents, exchanges the code, and writes
`~/.intentmeans/lan-node.json` with mode `0600` inside a `0700` directory.
The node credential is never printed — check the file exists with
`ls -l ~/.intentmeans/lan-node.json` instead. Use `--config <path>` to
place/test against a different file, and `--json` for a summary without the
credential value.

### Even more private: SSH tunnel (no LAN-facing bind)

Direct private-LAN pairing (above) exposes the coordinator on the LAN
interface. For an even more private setup, keep the coordinator bound to
loopback only and reach it over SSH instead:

1. On the host (M1 Mac), start the coordinator without `--lan`, so it binds
   only `127.0.0.1`:

   ```bash
   node scripts/lan-server.mjs serve --port 4310 \
     --data-dir ~/.intentmeans/lan-data \
     --projects openclinxr,opencloudxr,intent-means
   ```

2. On the worker, open an SSH tunnel from the worker to the host's loopback
   coordinator port and leave it running:

   ```bash
   ssh -N -L 4310:127.0.0.1:4310 <m1-host>
   ```

3. On the host, create the pairing code against the loopback server and
   advertise the loopback URL:

   ```bash
   node scripts/lan-server.mjs pair create \
     --server http://127.0.0.1:4310 \
     --advertise-url http://127.0.0.1:4310 \
     --data-dir ~/.intentmeans/lan-data \
     --ttl 300
   ```

4. On the worker, join through the tunnel via loopback:

   ```bash
   node scripts/lan-join.mjs \
     --server http://127.0.0.1:4310 \
     --code <CODE> \
     --name m4-macbook-pro
   ```

Worker commands (`lan-client.mjs …`) then also target
`http://127.0.0.1:4310` in the node config and travel through the tunnel,
while the coordinator itself is never reachable from the LAN interface.
For the same reason, the owner-token admin commands (`pair create`,
`nodes`, `status`) refuse to send the owner token to a non-loopback
`http://` URL — use loopback `http://`, `https://`, or this SSH tunnel.

## Using your local subscriptions

Each Mac keeps using its own signed-in agent subscriptions. Discovery
advertises what is installed **and** signed in locally, and heartbeats
refresh that advertisement — nothing is shared between machines:

| Agent    | Detected on PATH                          | Signed-in signal (presence/size/keys only)                                    | Advertised as        |
| -------- | ----------------------------------------- | ----------------------------------------------------------------------------- | -------------------- |
| Claude   | `claude`, or `~/.local/bin/claude`        | `~/.claude/.credentials.json` or `~/.claude.json` non-empty                   | `local-subscription` |
| Codex    | `codex`                                   | `~/.codex/auth.json` non-empty                                                | `local-subscription` |
| Grok     | `grok`                                    | `~/.grok/config.json` or `~/.grok/sessions` present                           | `local-subscription` |
| OpenCode | `opencode`, or `~/.opencode/bin/opencode` | `~/.local/share/opencode/auth.json` non-empty or `~/.config/opencode` present | `local-subscription` |

`canDelegate` is true only when the agent is both installed and signed in.
Authenticate each agent on its own machine with its own CLI (e.g.
`claude`, `codex login`, Grok sign-in, `opencode auth`) — never copy
credential files between Macs; the LAN protocol does not need them.

Daily worker commands:

```bash
alias im-lan='node scripts/lan-client.mjs'   # optional convenience

node scripts/lan-client.mjs agents                          # offline local check
node scripts/lan-client.mjs heartbeat                       # re-advertise agents
node scripts/lan-client.mjs nodes
node scripts/lan-client.mjs projects

node scripts/lan-client.mjs claim \
  --project openclinxr --branch feat/render \
  --files src/engine.ts,src/scene.ts --agent grok

node scripts/lan-client.mjs publish \
  --project openclinxr --kind hotspot --summary 'render loop API changed'

node scripts/lan-client.mjs poll --project openclinxr       # events since seq cursor
node scripts/lan-client.mjs poll --project openclinxr --since 42

node scripts/lan-client.mjs release \
  --project openclinxr --claim <claim-id> --version <version>

node scripts/lan-client.mjs propose-intent \
  --project openclinxr --title 'Offline-first queue' \
  --rationale 'Workers must survive brief LAN drops and resync by seq cursor'
```

Add `--config <path>` to any command to use a non-default node config, and
`--json` for machine-readable output. Convenience npm scripts are also
available: `pnpm lan:serve`, `pnpm lan:join`, `pnpm lan:client -- <args>`.

## Security posture

- **No credential sharing.** Each machine uses only its own agent
  subscriptions. The only secrets in play are the host's owner token
  (`<data-dir>/owner-token.txt`, `0600`, never printed) and each node's
  per-machine bearer credential (`~/.intentmeans/lan-node.json`, `0600`,
  never printed). The coordinator persists only token hashes.
- **Human-gated Intent.** `agent-worker` nodes get `403` on Intent
  mutations. Workers may only _propose_ intents
  (`pending_human_approval`); a human owner approves/applies them.
- **Short-lived, single-use pairing.** Codes are random, expire in minutes
  (clamped 30s–15min), can be redeemed once, and exchange attempts are
  rate-limited per client IP.
- **No public internet exposure.** Bind loopback by default; `--lan` binds
  all interfaces but the server refuses public/non-private hosts. There is
  no router/port-forwarding step and no CORS wildcard. Keep the coordinator
  on the private LAN; do not expose it via VPN split-tunnel mistakes,
  port forwarding, or a public IP.
- **Least privilege per node.** A worker credential can claim/publish/poll
  but cannot pair new nodes, create projects, revoke nodes, or set Intent.
  Revocation is an owner action (see API `DELETE /api/lan/nodes/<id>`).

## macOS firewall note

If the MacBook Pro cannot reach the host, check the host's macOS firewall
(**System Settings → Network → Firewall**). Allow incoming connections for
the terminal/Node process serving the coordinator (you may be prompted on
first LAN bind; otherwise add it under Firewall Options). Do not disable
the firewall — allow only the coordinator process, and keep it LAN-only.
Also confirm both Macs are on the same subnet/VLAN and that the host IP in
`--advertise-url` is its current LAN IPv4 (`ipconfig getifaddr en0`).

## Persistence, restart, and resync

Restarting the coordinator with the same `--data-dir` restores projects,
nodes, claims, tasks, intents, and per-project event sequences. Join
configs on workers keep working across restarts (same token hashes are
stored durably). After reconnecting, poll with your last seen cursor —
`poll --project <p> --since <seq>` — to receive exactly the missed events;
sequences are monotonic per project and survive restarts.

## Troubleshooting

- `401` — missing/unknown credential. Re-check `owner-token.txt` on the
  host (for `pair`/`nodes`/`status`) or the worker's `lan-node.json`.
- `403` — wrong role. Agent-workers cannot pair nodes or mutate Intent;
  use the owner token on the host for those.
- `409` — claim conflict (another node/agent holds an overlapping file) or
  stale `--version` on release. Poll/inspect claims, then retry with a
  disjoint file set or the current version.
- `410` — pairing code expired or already used. Create a fresh code.
- `429` — too many pairing exchanges from one IP in a minute; wait and retry.
- Connection refused on the worker — coordinator not running, wrong port,
  worker on a different VLAN, or the macOS firewall blocked Node (above).
