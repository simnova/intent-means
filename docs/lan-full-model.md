# LAN full model

The LAN coordinator serves the existing hierarchical IntentMeans model
(the PGLite database behind `packages/db`) alongside its own durable
state (`lan-state.json`, `lan-events.ndjson`) and is now the **single
authoritative writable store** for structured provisional means,
cage-match comparisons/decisions, evidence, and task results in that
model copy. Nothing new is modelled: intent versions, outcomes,
constraints, cage-match decisions, evidence, bounded contexts, repos and
provisional operating means live in the same tables, and operating means
are normalized with the kernel's existing `normalizeOperatingMeans`
helper (`packages/kernel/src/capsule-session.ts`).

This deliberately retires the legacy standalone `apps/api` /
`parallel-experiment-db` writable path for this data: two divergent
writable sources for the same decisions/evidence would corrupt the
single model. The LAN-owned `model-db` copy is the one writable store
(Postgres remains the production target per the locked owner decision;
the PGLite copy is the LAN-transportable form of that model).

```
<data-dir>/
  lan-state.json          existing LAN state (unchanged schema/role)
  lan-events.ndjson       existing audit mirror (unchanged)
  model-db/               LAN-owned copy of a full-model PGLite directory (authoritative, writable, single-process)
  model-map.json          LAN project -> model project mapping + import provenance
  model-links.json        task -> {outcomes, decisions, means, evidence, PRs, code} links
```

A server started without `model-db` (or `--model-db`) behaves exactly as
before: every existing route is unchanged and the `/model` routes answer
`404 MODEL_NOT_CONFIGURED` (after the usual `401` for unauthenticated calls).

## Model store and mapping

`serve` accepts `--model-db <dir>`; without it, `<data-dir>/model-db` is
used when present. The kernel opens the copy lazily, in the server process
only, on the first model request, and closes it on `close()`. Never open
the same PGLite directory from two processes — in particular, never open
the live full-model database; always import a byte copy (below). After
import, the LAN server process is the only process that may open
`<data-dir>/model-db`; offline tools either work through the HTTP API
(`backfill --server …`) or run with the server stopped.

`model-map.json` maps each LAN project to a model project, optionally with
a repo filter that restricts the outcome list and `watch_paths` for that
LAN view:

```json
{
  "version": 1,
  "importedAt": "2026-12-27T00:00:00.000Z",
  "projects": {
    "openclinxr": { "modelProjectId": "prj_openclinxr", "repoFullName": null },
    "opencloudxr": { "modelProjectId": "prj_openclinxr", "repoFullName": "simnova/open-cloudxr" },
    "intent-means": { "modelProjectId": "prj_intentmeans", "repoFullName": null }
  }
}
```

(`prj_openclinxr` owns both `simnova/OpenClinXR` and `simnova/open-cloudxr`;
the `opencloudxr` LAN project is the same model project filtered to the
open-cloudxr repo.) With no map file, the server falls back to that default
mapping.

### Approval provenance (read this before trusting "approved")

Approval is **preserved exactly, never created by the LAN server**:

- The latest `intent_versions` row for the mapped model project is read
  together with its `actor_id`. If that actor is a principal with role
  `owner` **in that model project**, the intent is `approved`
  (owner-authored); otherwise it is a `proposal` and must not be treated as
  approved.
- The import computes the same provenance once (source model project,
  intent version, actor id/role, approval status) and stamps it into
  `model-map.json`. Model rows are never rewritten.
- Existing LAN intent proposals stay `pending_human_approval`; the only
  LAN intent write remains the owner-only `POST /intent` route. No
  worker-accessible route can change intent content or approval status —
  task-link writes that carry approval/intent fields are rejected.
  Workers get a `403` on intent writes whose message points them at
  `POST /intent-proposals` instead.

## Writable store: single-process safety

All model writes (`createDecision`, `updateDecision`, `recordEvidence`
in `packages/kernel/src/lan-model.ts`) run inside the LAN server process
against the one opened PGLite handle:

- An internal async write mutex (promise queue) serializes concurrent
  HTTP writes, and each write runs in a single SQL transaction
  (decision/evidence row + `events` audit row commit or roll back
  together), so parallel requests cannot interleave half-written state.
- Before inserting rows with a foreign key to `principals`, the store
  ensures the actor principal exists: authenticated `agent-worker` nodes
  map to `lan_node_<nodeId>` with role `worker` (the valid non-owner
  role in the `principals` CHECK constraint — never `owner`), and
  `owner` requests reuse an existing `owner` principal for the project
  (creating `lan_owner` only if none exists).
- Writes lazily add the additive evidence columns (`definition_sha256`,
  `content_sha256`, `metrics`, `review_surface`, `environment_tier`)
  with `ADD COLUMN IF NOT EXISTS`, so byte copies imported from older
  schemas accept the full write shape; on current-schema copies this is
  a no-op.
- New decisions/evidence are visible immediately through the read APIs
  (`getProjectSummary`, `getOutcome`, `getMeans`, `getEvidence`,
  `validateLinks`, task context) because reads hit the same tables.

### Governance: what workers may write vs what needs the owner

| Write                                                                              | `agent-worker` | `owner` |
| ---------------------------------------------------------------------------------- | -------------- | ------- |
| Create provisional decision (`open`/`awaiting_real_surface`/`revisit_flagged`)     | allowed        | allowed |
| Create/update decision with status `certified`/`retired`, or any `verdict`         | **403**        | allowed |
| Update a decision that is already `certified`/`retired`                            | **403**        | allowed |
| Record evidence (`agent_harness` tier, `automated`/null review surface)            | allowed        | allowed |
| Evidence tier `real_surface_verdict`, review surface `web_reviewed`/`headset_worn` | **403**        | allowed |
| Change approved intent (`PUT/POST /intent`, approvals)                             | **403**        | allowed |
| Task links (incl. merge mode)                                                      | allowed        | allowed |

Every worker `403` above returns a message instructing the worker to
submit a proposal instead: `POST /api/lan/projects/:p/intent-proposals`
with `proposalKind: "high_risk_means"` and `targetDecisionId` for
decision certification/retirement/changes to certified decisions, or
`proposalKind: "intent"` for intent changes. Proposals stay
`pending_human_approval`; only the owner applying them changes the
approved model. Decision updates additionally require `expectedVersion`
(optimistic concurrency; stale writes answer `409`).

Evidence targeting an `outcome` or `constraint` is stamped
automatically with that target's `definition_sha256` from the project's
active intent version.

## Import / migration (offline, server stopped)

```sh
# 1. Make a byte copy of the full-model DB somewhere safe (never open the
#    live directory from the LAN server or this CLI):
cp -R <full-model-db> /path/to/model-copy

# 2. Import the copy (the source itself is never opened):
node scripts/lan-model.mjs import \
  --source /path/to/model-copy \
  --data-dir ~/.intentmeans/lan-data \
  --map openclinxr=prj_openclinxr,opencloudxr=prj_openclinxr@simnova/open-cloudxr,intent-means=prj_intentmeans \
  --json
```

`import` copies `--source` to a staging directory, opens **the copy**,
verifies it opens and counts rows per table (`projects`, `intent_versions`,
decisions, evidence, …), computes provenance, then moves it to
`<data-dir>/model-db` and writes `model-map.json`. It refuses to overwrite
an existing `model-db` unless `--replace` is passed; with `--replace` the
previous copy is kept as `<data-dir>/model-db.backup-<timestamp>`. Re-running
with the same source is safe/idempotent (verifies and replaces via the
backup path). Omit `--map` for the default mapping above, or use
`--map-file <file.json>` (`{projects:{…}}` or a bare record).

Rollback: stop the server, restore the backup
(`mv <data-dir>/model-db.backup-<ts> <data-dir>/model-db`) or simply delete
`model-db` + `model-map.json` to return to pre-import LAN behaviour. LAN
state, events, claims and pairings are never touched by import.

Offline links (prefer the API while the server runs):

```sh
node scripts/lan-model.mjs link --data-dir <dir> --project openclinxr \
  --task <task-id> --outcomes OUT-XR-01 --prs https://github.com/simnova/OpenClinXR/pull/123
# add --check-model (server stopped) to validate ids against the model copy
```

## HTTP API (authenticated like every other LAN route; TLS unchanged)

| Route                                                                                            | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/lan/projects/:p/model`                                                                 | Model summary: intent version, purpose, end state, forbidden/unlocked, outcomes (`id`, `status`, `domain`, `surface`, `observable`, `watch_paths`/`codePaths`), constraints, repos, bounded contexts, counts, `approvalStatus`/`approved`, provenance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /api/lan/projects/:p/model/outcomes/:outcomeId`                                             | Outcome + its decisions (cage matches, contenders, status), evidence (outcome + contender evidence), decision-linked constraints, PR evaluations, linked LAN tasks, code watch paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/lan/projects/:p/model/means`                                                           | All decisions for the model project + provisional operating means (`kind='note'`, `payload.kind='means'` events, normalized with `normalizeOperatingMeans` — latest per key, retired/expired dropped, `standing: "provisional"`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/lan/projects/:p/model/evidence[?targetType=&targetId=]`                                | Evidence rows (safe columns only: no token hashes, no principal GitHub ids).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/lan/projects/:p/tasks/:taskId/context`                                                 | Task + `intentLabel`, resolved parent intent (purpose/end state/version/approval), linked + file-inferred outcomes (with watch paths = code), associated decisions and operating means, evidence, constraints, and PR links (stored links plus `https://github.com/<owner>/<repo>/pull/<n>` URLs parsed from the task description/result summary). Works (with null parent intent) even without a model DB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/lan/projects/:p/tasks/:taskId/links`                                                   | Stored links for the task.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/lan/projects/:p/means` (alias `…/decisions`)                                          | Create a provisional means / cage-match decision: `{id?, outcomeId, surface?, constraintIds?, status?, question, budget?, contenders[], provisionalContenderId?, triggers?, supersedesId?, externalRef?, verdict?(owner), taskId?}`. `outcomeId`/`constraintIds`/`surface` are validated against the active intent/profile (`surface` defaults to the outcome's surface, then the first profile surface); `contenders` are `{id, label, github_repo_id?, ref?, ref_verified?, launch_handle?, summary?, code_paths?, pr_urls?}`. Workers may only set `open`/`awaiting_real_surface`/`revisit_flagged` and no `verdict` (else `403` with the proposal instruction). Returns `201` with the decision (`version: 1`), inserts a `decision_changed` model event, emits LAN event `decision_created`, and — when `taskId` is given — merges the decision + outcome (+ contender PRs) into that task's links. |
| `PATCH /api/lan/projects/:p/decisions/:decisionId` (alias `…/means/:decisionId`, `PUT` accepted) | Update a decision with `{expectedVersion (required), question?, status?, surface?, constraintIds?, contenders?, provisionalContenderId?, budget?, triggers?, externalRef?, verdict?(owner), taskId?}`. Stale `expectedVersion` → `409`. Workers get `403` when touching `certified`/`retired` decisions, setting those statuses, or modifying `verdict`. Increments `version`, records a `decision_changed` model event, emits `decision_updated`.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/lan/projects/:p/evidence`                                                             | Record structured evidence: `{id?, targetType: outcome\|constraint\|decision\|contender, targetId, tier?, kind, uri, contentSha256?, headSha?, repoFullName?\|githubRepoId?, metrics?, result, reviewSurface?, environmentTier?, taskId?}`. Defaults: tier `agent_harness`, result `info`. Outcome/constraint targets are stamped with the active intent's `definition_sha256`. Workers get `403` for tier `real_surface_verdict` or review surfaces `web_reviewed`/`headset_worn`. Returns `201`, inserts an `evidence_recorded` model event, emits LAN event `evidence_recorded`, and merges the evidence id (+ outcome/decision + PRs from `metrics`) into `taskId` links when given.                                                                                                                                                                                                                 |
| `PUT\|POST\|PATCH /api/lan/projects/:p/tasks/:taskId/links`                                      | Link fields: `{outcomeIds[], decisionIds[], meansKeys[], evidenceIds[], pullRequests[], codePaths[], intentLabel, mode?}`. `PUT`/`POST` keep the historical per-field replace behaviour; `PATCH` (or `mode: "merge"` / `merge: true`) **unions** the provided lists into the stored lists, so adding a PR link cannot wipe outcome/decision/evidence links. Owners **and workers** may add links; referenced model ids are validated against the model (unknown ids → `400`). Link writes never change intent content or approval, never edit the task record, and persist to `model-links.json` (atomic, `0600`, survives restart).                                                                                                                                                                                                                                                                     |

Typical context navigation for a worker agent:

1. `GET …/tasks/:id/context` — parent intent + outcomes + means + evidence + PRs.
2. Follow `codePaths`/`watchPaths` into the repo; follow decision ids into
   `GET …/model/outcomes/:outcomeId` for cage-match contenders.

## CLI

```sh
node scripts/lan-client.mjs model        --project openclinxr --json
node scripts/lan-client.mjs outcome      --project openclinxr --outcome OUT-XR-01 --json
node scripts/lan-client.mjs means        --project openclinxr --json
node scripts/lan-client.mjs evidence     --project openclinxr --json
node scripts/lan-client.mjs task-context --project openclinxr --task <task-id> --json
node scripts/lan-client.mjs task-link    --project openclinxr --task <task-id> \
  --outcomes OUT-XR-01 --decisions D-5 \
  --prs https://github.com/simnova/OpenClinXR/pull/123 --merge --json
node scripts/lan-server.mjs serve --data-dir <dir> --model-db <dir>   # explicit model copy
```

Writable-store CLI (all authenticated like the routes above; workers hit
the same `403` governance, owners may certify):

```sh
node scripts/lan-client.mjs decision-create --project openclinxr \
  --outcome OUT-XR-01 --question "Which renderer?" \
  --contenders '[{"id":"D-1:opt-1","label":"A","github_repo_id":111,"ref":"main","ref_verified":true}]' \
  --provisional D-1:opt-1 --task <task-id> --json   # alias: means-create
node scripts/lan-client.mjs decision-update --project openclinxr --decision D-1 \
  --expected-version 1 --status awaiting_real_surface --json   # alias: means-update
node scripts/lan-client.mjs evidence-record --project openclinxr \
  --target-type outcome --target-id OUT-XR-01 --kind benchmark --result pass \
  --uri https://example.test/bench --metrics '{"summary":"12ms"}' \
  --repo owner/repo --env-tier offline_ci --task <task-id> --json
node scripts/lan-client.mjs task-link --project <p> --task <id> \
  --prs https://github.com/owner/repo/pull/9 --merge --json
# ^ --merge (PATCH) unions lists instead of replacing them; --replace or
#   no flag keeps the historical PUT per-field replace.
node scripts/lan-client.mjs propose-intent --project <p> --title "Certify D-1" \
  --rationale "Evidence in …" --proposal-kind high_risk_means --target-decision D-1 --json
```

Kernel `LanTeamClient` gained matching methods (`createDecision`/
`createMeans`, `updateDecision`/`updateMeans`, `recordEvidence`,
`patchTaskLinks`).

### Backfill legacy LAN artifacts into the model

`backfill` converts pre-writable-store artifacts — recorded `means` /
decision events in `lan-events.ndjson`, completed tasks in
`lan-state.json`, and existing `model-links.json` relations — into
structured `decisions`/`evidence` rows with deterministic ids
(`D-EVT-<hash12>`, `ev_evt_<hash12>`, `ev_task_<taskId>`), so re-running
is idempotent (already-present rows are skipped) and also attaches the
backfilled ids to their tasks' links:

```sh
# Offline (server stopped — this process opens model-db; never two at once):
node scripts/lan-model.mjs backfill --data-dir ~/.intentmeans/lan-data --dry-run --json
node scripts/lan-model.mjs backfill --data-dir ~/.intentmeans/lan-data --json

# Live (recommended while serving — applies through the pinned HTTPS API,
# never opens PGLite locally):
node scripts/lan-model.mjs backfill --data-dir ~/.intentmeans/lan-data \
  --server https://<lan-ip>:4310 --config ~/.intentmeans/lan-node.json --json
```

Completed-task evidence (`kind: "task_result"`) targets the task's
linked decision/outcome (or the project's first active outcome) and
carries `taskId`, title, summary, PR URLs, code paths and completion
time in `metrics`. Means events become provisional decisions with a
single derived contender (or the recorded contenders when present).

All existing `lan-client` / `lan-server` commands are unchanged; `--model-db`
is the only new server flag. Kernel `LanTeamClient` gained matching methods
(`getModel`, `getModelOutcome`, `getModelMeans`, `getModelEvidence`,
`getTaskContext`, `getTaskLinks`, `putTaskLinks`/`linkTask`).

## Safety notes

- Model endpoints never expose the `tokens` table, token/owner hashes,
  principal GitHub user ids, the owner token, or TLS keys — queries select
  only the columns listed above.
- The model DB has exactly one writer process: the LAN server. Its
  writes are serialized through an internal queue and wrapped in SQL
  transactions; no other process may open the copy while it runs (use
  the HTTP API, or stop the server — offline `link`/`backfill` warn
  about this). One PGLite directory, one process, always.
- Bindings/TLS/pairing are untouched: serve the model over the same
  loopback/TLS + bearer-token transport as every other LAN route.
