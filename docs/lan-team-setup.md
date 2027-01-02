# IntentMeans LAN team setup

Coordinate coding agents on two Macs over your home / office LAN — no cloud
relay, no public port, and no shared credentials. One Mac hosts a small
durable coordinator; the other joins by exchanging a short-lived pairing
code for its own per-node credential that only ever lives on that Mac.

Typical setup below: **M1 Mac = host (coordinator)**, **M4 MacBook Pro =
worker node**. Swap the roles if you prefer; the commands are identical.

**Recommended (primary) path: Encrypted Direct LAN (Auto-TLS + Certificate
Pinning).** `serve --lan` automatically generates a per-host self-signed
TLS certificate and serves HTTPS; `pair create` prints a single
copy-pasteable `lan-join` command carrying the server's exact certificate
as compact `--tls-cert <base64url-der>`, and the worker pins that
certificate with `rejectUnauthorized: true` before any pairing code or
bearer token is sent. No manual SSH tunnel and no cleartext HTTP on the LAN
are needed. The loopback + SSH tunnel setup is documented further below as
an optional alternative, and plaintext direct LAN binding remains an
insecure fallback only.

## How it works

- The coordinator (`scripts/lan-server.mjs serve`) stores durable state
  (projects, nodes, claims, tasks, events) in a data directory. On first
  boot it creates `owner-token.txt` (mode `0600`) there — that file **is**
  the owner credential, never printed to the terminal.
- With TLS enabled (the default for `serve --lan`), the coordinator also
  creates `lan-tls.key` and `lan-tls.crt` (both mode `0600`) in the same
  data directory: a self-signed EC P-256 certificate valid for 365 days,
  with loopback/localhost and any detected private LAN IPv4 addresses in
  its SAN. Its SHA-256 fingerprint (`sha256:<64 hex>`) is printed at
  startup; it is public information, not a secret.
- A worker joins with a pairing code that lives for a few minutes and can
  be redeemed **exactly once** (`scripts/lan-join.mjs`). Joining detects the
  locally installed coding agents and exchanges the code for a per-machine
  `agent-worker` credential saved to `~/.intentmeans/lan-node.json`
  (directory `0700`, file `0600`), together with the server URL, the pinned
  `tlsCertPem`, and its `tlsFingerprint`. The credential value is never
  printed. Joining refuses to overwrite an existing config (pass `--force`
  to replace it) and checks the config directory can be created and
  written before the code is redeemed.
- Workers then use `scripts/lan-client.mjs` to heartbeat, claim files,
  publish updates, poll events, and propose intents. Claim conflicts return
  `409`; stale claim/intent versions conflict on optimistic concurrency.
- Agent discovery only checks that a CLI binary exists, that a
  credential/config file exists and is non-empty, and top-level JSON key
  names — except Cursor, whose sign-in is the `isAuthenticated` boolean
  reported by `cursor-agent status` (its login lives in the macOS
  keychain, so there is no credential file to check, and no other status
  field is read), and Antigravity, whose sign-in is the existence of its
  macOS keychain login item (the credential value is never requested) or
  an `active` top-level key name in `~/.gemini/google_accounts.json`.
  **Credential values are never read into reports or transmitted.**

Certificate pinning mechanics: the pinned HTTPS client connects with
`rejectUnauthorized: true` and `ca: [<pinned cert PEM>]`, so OpenSSL
performs full X.509 validation (signature and validity dates) for the
exact self-signed host certificate as the sole trust anchor. A strict
`checkServerIdentity(hostname, peerCert)` callback then hashes the peer
leaf certificate (DER) with SHA-256 and compares it in constant time
(`crypto.timingSafeEqual`) against the pinned certificate's digest — for
any IP or hostname. This all happens during the TLS handshake, **before**
the socket is handed to the HTTP client, so not a single byte of HTTP
headers or body — which is where the pairing code or the
`Authorization: Bearer …` token would travel — is written until the
server's certificate is verified. A wrong certificate fails with
`TLS certificate fingerprint mismatch` and the server never receives the
request (the pairing code stays unredeemed). TLS 1.2 or newer is required
on both sides. The certificate travels in the join command as compact
base64url DER (`--tls-cert <base64url-der>`, ~450–550 characters), and an
optional `--tls-pin sha256:<fingerprint>` cross-checks its SHA-256 digest
before any socket is opened.

## Prerequisites (both Macs)

- This repository checked out (same branch/build on both machines is ideal).
- Node.js ≥ 26 and OpenSSL on PATH (used once to generate the host's
  self-signed certificate). Build the kernel once per checkout:

  ```bash
  pnpm install
  pnpm --filter @intentmeans/kernel build
  ```

- Both Macs on the same private LAN/VLAN. Treat the LAN as the trust
  boundary: the coordinator refuses non-loopback binds that are not
  private (RFC 1918 / link-local / ULA) addresses, and refuses plaintext
  LAN binds unless you explicitly opt in (see the fallback below).

## Recommended setup: Encrypted Direct LAN (Auto-TLS + Certificate Pinning)

Three steps. The host needs no SSH tunnel and the worker needs no manual
certificate handling — the exact pinned certificate travels inside the
single copy-pasteable join command as `--tls-cert <base64url-der>`.

### 1. Host (M1 Mac): start the coordinator on the LAN (TLS on by default)

```bash
node scripts/lan-server.mjs serve --lan --port 4310 \
  --data-dir ~/.intentmeans/lan-data \
  --projects openclinxr,opencloudxr,intent-means
```

`--lan` binds `0.0.0.0`, enables TLS automatically (no extra flag needed),
seeds the listed projects idempotently, and prints the listening URLs plus
the certificate fingerprint, e.g.:

```text
IntentMeans LAN team server listening on https://127.0.0.1:4310
LAN address(es):
  https://192.168.1.42:4310
TLS certificate fingerprint: sha256:<64 hex characters>
```

State (including `lan-tls.key` / `lan-tls.crt`) survives restarts in
`--data-dir`; the same certificate — and therefore the same fingerprint —
is reused on the next boot. Press Ctrl-C (SIGINT/SIGTERM) to stop.

### 2. Host: create a pairing code (prints the one-line join command)

```bash
node scripts/lan-server.mjs pair create --data-dir ~/.intentmeans/lan-data
```

Valid 5 minutes by default. Because `lan-tls.crt` exists in the data
directory, this talks to the coordinator over pinned
`https://127.0.0.1:4310` and prints a single copy-pasteable join command
for the other Mac, advertising the host's LAN address:

```bash
node scripts/lan-join.mjs --server https://<m1-lan-ip>:4310 --code <CODE> --tls-cert <base64url-der>
```

Add `--json` for machine-readable output (`code`, `expiresAt`, `tlsCert`,
`tlsFingerprint`, `joinCommand`). Override the advertised address with
`--advertise-url <url>` if needed. The `--tls-cert` value is the host's
`lan-tls.crt` encoded as compact base64url DER; the worker pins that exact
self-signed certificate with `rejectUnauthorized: true` (plus a SHA-256
`checkServerIdentity` pin check), optionally cross-checked by
`--tls-pin sha256:<fingerprint>`.

### 3. Worker (M4 MacBook Pro): paste and run that one command

```bash
node scripts/lan-join.mjs --server https://<m1-lan-ip>:4310 --code <CODE> --tls-cert <base64url-der> --name m4-macbook-pro
```

(Exactly the command printed by `pair create` — copy the whole line.) This
detects local agents, verifies the server certificate against the pinned
`--tls-cert` certificate, exchanges the code, and writes
`~/.intentmeans/lan-node.json` with mode `0600` inside a `0700` directory,
including `serverUrl`, `tlsCertPem`, and `tlsFingerprint`. The node
credential is never printed — check the file exists with
`ls -l ~/.intentmeans/lan-node.json` instead. Use `--config <path>` to
place/test against a different file, and `--json` for a summary without
the credential value. If the config file already exists, `lan-join` exits
non-zero _before_ redeeming the pairing code and leaves the file
untouched: pass `--config <other-path>` to save elsewhere, or `--force`
to replace the existing credential. Join also verifies the config
directory can be created and written before contacting the server, and
writes the credential through a `0600` temp file renamed into place, so
a failed write never spends the code or truncates an old config.
`--tls-cert` also accepts a PEM file path, and an
optional `--tls-pin sha256:<fingerprint>` cross-checks the certificate's
SHA-256 digest before any socket is opened.

Worker commands (`lan-client.mjs …`) then automatically reuse the saved
`tlsCertPem` (whose digest is `tlsFingerprint`) for every pinned HTTPS
request (`heartbeat`, `nodes`, `projects`, `claim`, `release`, `publish`,
`poll`, `propose-intent`); an explicit `--tls-cert <base64url-der-or-pem-path>`
overrides it, with `--tls-pin <sha256:…>` as an optional cross-check. If
the certificate does not match (wrong host, regenerated certificate),
requests fail closed with a fingerprint mismatch before anything secret is
sent — re-run `pair create` on the host and join again (or update
`tlsCertPem`/`tlsFingerprint` in `lan-node.json`) to pick up a rotated
certificate. Unpinned `https://` (no saved or explicit certificate) also
fails closed.

### Inspect the team from the host at any time

```bash
node scripts/lan-server.mjs nodes  --data-dir ~/.intentmeans/lan-data
node scripts/lan-server.mjs status --data-dir ~/.intentmeans/lan-data
```

When the server URL is `https://…`, these owner commands automatically
read `<data-dir>/lan-tls.crt` and pin that exact certificate (override
with `--tls-cert <base64url-der-or-pem-path>`, cross-checked by `--tls-pin`,
when administering a different host's coordinator).

Also useful on loopback for tests: `serve --tls --host 127.0.0.1 --port
4310` enables the same auto-TLS pinned setup without binding the LAN
interface.

## Alternative: loopback + SSH tunnel

The coordinator can also bind only `127.0.0.1` on the host with the worker
reaching it through an SSH tunnel, so pairing codes and bearer tokens
travel inside SSH and the coordinator is never reachable from the LAN
interface. Plain loopback `serve` (without `--tls`) stays HTTP for this
setup.

### 1. Host (M1 Mac): start the coordinator on loopback only

```bash
node scripts/lan-server.mjs serve --port 4310 \
  --data-dir ~/.intentmeans/lan-data \
  --projects openclinxr,opencloudxr,intent-means
```

Do **not** pass `--lan` or a non-loopback `--host`: without `--lan` the
default bind is `127.0.0.1` (host-local only), which is exactly what the
tunnel needs. The server seeds the listed projects idempotently; state
survives restarts in `--data-dir`. Press Ctrl-C (SIGINT/SIGTERM) to stop.

### 2. Worker (M4 MacBook Pro): open the SSH tunnel

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4310:127.0.0.1:4310 <m1-host>
```

Leave this running in its own terminal. It forwards the worker's own
`127.0.0.1:4310` to the coordinator's loopback port on the host, so all
following worker traffic stays inside the encrypted SSH connection.

### 3. Host: create a pairing code against the loopback server

```bash
node scripts/lan-server.mjs pair create \
  --server http://127.0.0.1:4310 \
  --advertise-url http://127.0.0.1:4310 \
  --data-dir ~/.intentmeans/lan-data \
  --ttl 300
```

Valid 5 minutes by default. It prints the expiry and a ready-to-copy join
command pointing at the loopback URL. Add `--json` for machine-readable
output (`code`, `expiresAt`, `joinCommand`).

### 4. Worker: join through the tunnel via loopback

```bash
node scripts/lan-join.mjs \
  --server http://127.0.0.1:4310 \
  --code <CODE> \
  --name m4-macbook-pro
```

This detects local agents, exchanges the code, and writes
`~/.intentmeans/lan-node.json` with mode `0600` inside a `0700` directory.
The node credential is never printed — check the file exists with
`ls -l ~/.intentmeans/lan-node.json` instead. Use `--config <path>` to
place/test against a different file, and `--json` for a summary without the
credential value. As in the encrypted setup above, an existing config is
refused before the pairing code is redeemed unless `--force` is passed,
and the config directory's writability is checked before any request.

Worker commands (`lan-client.mjs …`) then also target
`http://127.0.0.1:4310` in the node config and travel through the tunnel,
while the coordinator itself is never reachable from the LAN interface.
For the same reason, the owner-token admin commands (`pair create`,
`nodes`, `status`) refuse to send the owner token to a non-loopback
`http://` URL — use loopback `http://`, pinned `https://`, or this SSH
tunnel.

### Inspect the team from the host at any time

```bash
node scripts/lan-server.mjs nodes  --data-dir ~/.intentmeans/lan-data
node scripts/lan-server.mjs status --data-dir ~/.intentmeans/lan-data
```

## Fallback: direct LAN over plaintext HTTP (insecure)

> **Warning:** only if you explicitly disable TLS. With `--no-tls`, pairing
> codes and bearer tokens (owner and per-node) travel in **cleartext HTTP**
> on the LAN and can be observed or replayed by anything on that network
> segment. Use this only on an isolated private LAN/VLAN you fully trust,
> and only when neither the encrypted direct LAN nor an SSH tunnel is
> possible.

`serve --lan --no-tls` (or a non-loopback `--host` with `--no-tls`)
**fails closed** unless you pass the explicit opt-in flag
`--allow-insecure-lan-http`. With the flag, the server prints a cleartext
warning to stderr on startup, and `lan-join` prints a similar warning when
joining a non-loopback `http://` URL.

1. On the host, start the coordinator on the LAN without TLS:

   ```bash
   node scripts/lan-server.mjs serve --lan --no-tls --allow-insecure-lan-http --port 4310 \
     --data-dir ~/.intentmeans/lan-data \
     --projects openclinxr,opencloudxr,intent-means
   ```

   With `--lan` it binds `0.0.0.0`, seeds the listed projects idempotently,
   and prints the listening URL plus detected LAN IPv4 address(es), e.g.:

   ```text
   IntentMeans LAN team server listening on http://127.0.0.1:4310
   LAN address(es):
     http://192.168.1.42:4310
   ```

   To bind one specific address instead, use `--host <private-ip>` (with
   `--lan --no-tls --allow-insecure-lan-http`).

2. On the host, create a pairing code advertising the LAN URL:

   ```bash
   node scripts/lan-server.mjs pair create \
     --server http://127.0.0.1:4310 \
     --advertise-url http://192.168.1.42:4310 \
     --data-dir ~/.intentmeans/lan-data \
     --ttl 300
   ```

3. On the worker (same LAN, within the TTL), join over the LAN:

   ```bash
   node scripts/lan-join.mjs \
     --server http://192.168.1.42:4310 \
     --code <CODE> \
     --name m4-macbook-pro
   ```

   `lan-join` warns on stderr that the pairing code and issued token will
   travel in cleartext. Prefer the encrypted direct LAN above whenever
   possible.

## Using your local subscriptions

Each Mac keeps using its own signed-in agent subscriptions. Discovery
advertises what is installed **and** signed in locally, and heartbeats
refresh that advertisement — nothing is shared between machines:

| Agent       | Detected on PATH                                                                                                                                                                                                                                             | Signed-in signal (presence/size/keys only)                                                                                                                                                     | Advertised as        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Claude      | `claude`, or `~/.local/bin/claude`                                                                                                                                                                                                                           | `~/.claude/.credentials.json` or `~/.claude.json` non-empty                                                                                                                                    | `local-subscription` |
| Codex       | `codex`                                                                                                                                                                                                                                                      | `~/.codex/auth.json` is a JSON object with at least one top-level key (key names only)                                                                                                         | `local-subscription` |
| Grok        | `grok`                                                                                                                                                                                                                                                       | `~/.grok/config.json` or `~/.grok/sessions` present                                                                                                                                            | `local-subscription` |
| OpenCode    | `opencode`, or `~/.opencode/bin/opencode`                                                                                                                                                                                                                    | `~/.local/share/opencode/auth.json` is a JSON object with at least one top-level key (key names only); `~/.config/opencode` alone does not count as signed in                                  | `local-subscription` |
| Cursor      | `cursor-agent` on PATH, or `~/.local/bin/cursor-agent` (executable); an `agent` command (`agent` on PATH or `~/.local/bin/agent`) only when it resolves through symlinks to `cursor-agent` or under a `cursor-agent` directory — a Grok `agent` never counts | `cursor-agent status --format json` reports `isAuthenticated: true` (only that boolean is read)                                                                                                | `local-subscription` |
| Antigravity | `agy` on PATH, or `~/.local/bin/agy` (executable), or `~/.gemini/bin/agy` (executable)                                                                                                                                                                       | macOS keychain login item exists (service `gemini`, account `antigravity`; existence only, value never read) or `~/.gemini/google_accounts.json` has an `active` top-level key (key name only) | `local-subscription` |

The Cursor editor app (`/Applications/Cursor.app`) alone does **not**
count as the Cursor agent CLI: installing the editor does not make Cursor
installed or delegatable — the `cursor-agent` CLI above must be present.

The Antigravity IDE app (`/Applications/Antigravity.app`) alone likewise
does **not** count as the Antigravity CLI: the `agy` binary above must be
present for Antigravity to be installed or delegatable. Discovery never
runs an Antigravity prompt (nor `agy usage`, `agy models`, or anything
else that contacts the service) — the only Antigravity invocation is
`agy --version` for the version string.

`canDelegate` is true only when the agent is both installed and signed in.
Authenticate each agent on its own machine with its own CLI (e.g.
`claude`, `codex login`, Grok sign-in, `opencode auth`, Cursor sign-in via
the `cursor-agent` CLI, Antigravity sign-in via the `agy` CLI) — never copy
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

## Shared Task Queue

Projects carry a lightweight ranked task queue: a human or lead agent creates
tasks tied to an Intent, and joining agents atomically claim the highest-ranked
suitable open task for their local agents/capabilities — no polling chatter.
Tasks are claimed inside a strict server-side mutation, so two workers racing
`task-claim-next` can never claim the same task.

```bash
# Advertise extra node capabilities (persisted on the node at heartbeat).
node scripts/lan-client.mjs heartbeat --cap gpu,rust

# Create ranked tasks (priority -1000..1000; higher wins).
node scripts/lan-client.mjs task-create --project openclinxr \
  --title 'GPU render pass' --intent <intent-id> --priority 10 \
  --require-cap gpu --prefer-agent claude --files src/engine.ts

# Inspect the queue ranked and/or filtered to what this node can run.
node scripts/lan-client.mjs tasks --project openclinxr --ranked --suitable
node scripts/lan-client.mjs tasks --project openclinxr --status open --intent <intent-id>

# Atomically claim the best suitable task (or one specific task).
node scripts/lan-client.mjs task-claim-next --project openclinxr --agent claude --cap gpu
node scripts/lan-client.mjs task-claim --project openclinxr --task <task-id> --agent claude

# Finish, fail, or release a claimed task back to the open queue.
node scripts/lan-client.mjs task-complete --project openclinxr --task <task-id> --summary 'Done'
node scripts/lan-client.mjs task-complete --project openclinxr --task <task-id> --failed --summary 'Blocked'
node scripts/lan-client.mjs task-release --project openclinxr --task <task-id> --reason 'Waiting on assets'
```

Releasing a claimed task needs a `--reason`, and `--failed` needs a `--summary`:
what was tried and what stopped it. The text is kept in the task's
`failedApproaches`, and the next worker gets it in its prompt.

Ranking is priority descending, then preferred-agent match for the claiming
node, then oldest first. A task may require an agent (`--require-agent`) and/or
capabilities (`--require-cap`, e.g. `gpu,rust`); claiming nodes must satisfy
them (already-claimed tasks return `409 TASK_ALREADY_CLAIMED`, unsuitable ones
`400 CAPABILITY_MISMATCH`). Only the owner or the assigned node may complete or
release a task. Add `--json` to any command for machine-readable output;
`task-claim-next` prints `{ claimed: false, task: null }` when nothing suitable
is open.

### Deferred / hold tasks

Use `deferred` or `hold` status for work that should stay out of the claim queue
(for example, waiting on hardware or an external blocker). `hold` is the alias
for hardware/external blockers.

```bash
# Defer or hold a task (reason is optional; --reason-file also supported).
node scripts/lan-client.mjs task-defer --project openclinxr --task <task-id> --reason 'Waiting on GPU host'
node scripts/lan-client.mjs task-hold --project openclinxr --task <task-id> --reason 'Needs external hardware'

# Create or update a task directly as deferred/hold.
node scripts/lan-client.mjs task-create --project openclinxr --title 'GPU pass' --deferred
node scripts/lan-client.mjs task-create --project openclinxr --title 'Lab rig test' --hold
node scripts/lan-client.mjs task-create --project openclinxr --title 'GPU pass' --status deferred
node scripts/lan-client.mjs task-update --project openclinxr --task <task-id> --status hold

# Inspect deferred/hold tasks.
node scripts/lan-client.mjs tasks --project openclinxr --status deferred
```

Deferred/hold tasks are excluded from `task-claim-next` and normal claim ranking
until moved back to `open` (for example, `task-update --project <p> --task <id> --status open`).

## Security posture

- **Encrypted direct LAN by default.** `serve --lan` enables auto-generated
  TLS (per-host self-signed EC P-256 certificate, `lan-tls.key` /
  `lan-tls.crt` mode `0600`, TLS 1.2+) and clients pin the exact
  certificate delivered through the pairing flow as
  `--tls-cert <base64url-der>`, verified with `rejectUnauthorized: true`
  (`ca: [<certPem>]` plus a SHA-256 `checkServerIdentity` digest check).
  The pin is verified before any HTTP byte is sent, so pairing codes and
  bearer tokens never cross the LAN in cleartext and a MITM with a
  different certificate — even one signed by a public CA — is rejected
  before it sees a secret. The certificate and its fingerprint are public;
  the private key never leaves the host.
- **Loopback + SSH tunnel as an alternative.** Binding only `127.0.0.1`
  and carrying traffic inside SSH remains supported (plain loopback
  `serve` without `--tls`).
- **Plaintext LAN only by explicit opt-in.** `serve --lan --no-tls`
  additionally requires `--allow-insecure-lan-http` and remains cleartext
  HTTP — treat it as an insecure fallback for isolated private LANs only.
- **No credential sharing.** Each machine uses only its own agent
  subscriptions. The only secrets in play are the host's owner token
  (`<data-dir>/owner-token.txt`, `0600`, never printed), the host's TLS
  private key (`<data-dir>/lan-tls.key`, `0600`, never printed or sent),
  and each node's per-machine bearer credential
  (`~/.intentmeans/lan-node.json`, `0600`, never printed). The coordinator
  persists only token hashes.
- **Human-gated Intent.** `agent-worker` nodes get `403` on Intent
  mutations. Workers may only _propose_ intents
  (`pending_human_approval`); a human owner approves/applies them.
- **Short-lived, single-use pairing.** Codes are random, expire in minutes
  (clamped 30s–15min), can be redeemed once, and exchange attempts are
  rate-limited per client IP.
- **No public internet exposure.** Bind loopback by default (SSH tunnel)
  or private LAN addresses with TLS (`--lan`); even the plaintext fallback
  refuses public/non-private hosts. There is no router/port-forwarding
  step and no CORS wildcard. Keep the coordinator on the private LAN; do
  not expose it via VPN split-tunnel mistakes, port forwarding, or a
  public IP.
- **Least privilege per node.** A worker credential can claim/publish/poll
  but cannot pair new nodes, create projects, revoke nodes, or set Intent.
  Revocation is an owner action (see API `DELETE /api/lan/nodes/<id>`).

## macOS firewall note

In the recommended encrypted direct LAN setup the coordinator is reachable
from the LAN interface over HTTPS, so the host may need an inbound Node
exception: if the MacBook Pro cannot reach the host, check the host's
macOS firewall (**System Settings → Network → Firewall**) and allow
incoming connections for the terminal/Node process serving the coordinator
(you may be prompted on first LAN bind; otherwise add it under Firewall
Options). Do not disable the firewall — allow only the coordinator
process, and keep it LAN-only. In the tunnel alternative the coordinator
is not reachable from the LAN interface, so the host does not need an
inbound Node exception — but SSH to the host must be reachable (enable
**Remote Login** on the M1 if the tunnel cannot connect). Also confirm
both Macs are on the same subnet/VLAN and that the host IP in the join
command is its current LAN IPv4 (`ipconfig getifaddr en0`).

## Persistence, restart, and resync

Restarting the coordinator with the same `--data-dir` restores projects,
nodes, claims, tasks, intents, and per-project event sequences, and reuses
the same TLS certificate/fingerprint. Join configs on workers keep working
across restarts (same token hashes are stored durably). After reconnecting,
poll with your last seen cursor — `poll --project <p> --since <seq>` — to
receive exactly the missed events; sequences are monotonic per project and
survive restarts.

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
- `TLS certificate fingerprint mismatch` — the server's certificate does
  not match the pinned `--tls-cert` certificate / saved `tlsCertPem`
  (most often after the host regenerated `lan-tls.crt`, or you joined the
  wrong host). No HTTP request was sent. Re-run `pair create` on the host
  to get the current `--tls-cert` value and join again, or update
  `tlsCertPem` in `lan-node.json`.
- Server refuses to start with an `--allow-insecure-lan-http` message —
  you passed `--lan` or a non-loopback `--host` together with `--no-tls`
  over plaintext HTTP. Either drop `--no-tls` for the encrypted direct LAN
  (recommended), use the loopback + SSH tunnel setup, or add
  `--allow-insecure-lan-http` on an isolated private LAN only.
- Connection refused on the worker — coordinator not running, wrong port,
  worker on a different VLAN, or the macOS firewall blocked Node (above).
  In tunnel mode, also confirm the SSH tunnel is still running on the
  worker and `<m1-host>` is correct/reachable.
