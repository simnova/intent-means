# LAN full model

The LAN coordinator can serve the existing hierarchical IntentMeans model
(the PGLite database behind `packages/db`) **read-only** alongside its own
durable state (`lan-state.json`, `lan-events.ndjson`). Nothing new is
modelled: intent versions, outcomes, constraints, cage-match decisions,
evidence, bounded contexts, repos and provisional operating means are read
from the same tables, and operating means are normalized with the kernel's
existing `normalizeOperatingMeans` helper (`packages/kernel/src/capsule-session.ts`).

```
<data-dir>/
  lan-state.json          existing LAN state (unchanged schema/role)
  lan-events.ndjson       existing audit mirror (unchanged)
  model-db/               byte copy of a full-model PGLite directory (read-only)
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
the live full-model database; always import a byte copy (below).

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
  task-link writes that carry approval/intent fields are rejected, and
  model routes are read-only for every role.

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

| Route                                                             | Result                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/lan/projects/:p/model`                                  | Model summary: intent version, purpose, end state, forbidden/unlocked, outcomes (`id`, `status`, `domain`, `surface`, `observable`, `watch_paths`/`codePaths`), constraints, repos, bounded contexts, counts, `approvalStatus`/`approved`, provenance.                                                                                                                                                      |
| `GET /api/lan/projects/:p/model/outcomes/:outcomeId`              | Outcome + its decisions (cage matches, contenders, status), evidence (outcome + contender evidence), decision-linked constraints, PR evaluations, linked LAN tasks, code watch paths.                                                                                                                                                                                                                       |
| `GET /api/lan/projects/:p/model/means`                            | All decisions for the model project + provisional operating means (`kind='note'`, `payload.kind='means'` events, normalized with `normalizeOperatingMeans` — latest per key, retired/expired dropped, `standing: "provisional"`).                                                                                                                                                                           |
| `GET /api/lan/projects/:p/model/evidence[?targetType=&targetId=]` | Evidence rows (safe columns only: no token hashes, no principal GitHub ids).                                                                                                                                                                                                                                                                                                                                |
| `GET /api/lan/projects/:p/tasks/:taskId/context`                  | Task + `intentLabel`, resolved parent intent (purpose/end state/version/approval), linked + file-inferred outcomes (with watch paths = code), associated decisions and operating means, evidence, constraints, and PR links (stored links plus `https://github.com/<owner>/<repo>/pull/<n>` URLs parsed from the task description/result summary). Works (with null parent intent) even without a model DB. |
| `GET /api/lan/projects/:p/tasks/:taskId/links`                    | Stored links for the task.                                                                                                                                                                                                                                                                                                                                                                                  |
| `PUT\|POST /api/lan/projects/:p/tasks/:taskId/links`              | Merge provided link fields: `{outcomeIds[], decisionIds[], meansKeys[], evidenceIds[], pullRequests[], codePaths[], intentLabel}`. Owners **and workers** may add links; referenced model ids are validated against the model (unknown ids → `400`). Link writes never change intent content or approval, never edit the task record, and persist to `model-links.json` (atomic, `0600`, survives restart). |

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
  --prs https://github.com/simnova/OpenClinXR/pull/123 --json
node scripts/lan-server.mjs serve --data-dir <dir> --model-db <dir>   # explicit model copy
```

All existing `lan-client` / `lan-server` commands are unchanged; `--model-db`
is the only new server flag. Kernel `LanTeamClient` gained matching methods
(`getModel`, `getModelOutcome`, `getModelMeans`, `getModelEvidence`,
`getTaskContext`, `getTaskLinks`, `putTaskLinks`/`linkTask`).

## Safety notes

- Model endpoints never expose the `tokens` table, token/owner hashes,
  principal GitHub user ids, the owner token, or TLS keys — queries select
  only the columns listed above.
- The model DB is opened read-only in spirit: the server issues only
  `SELECT`s. Stop all other processes on that copy before importing/linking
  offline (one PGLite directory, one process).
- Bindings/TLS/pairing are untouched: serve the model over the same
  loopback/TLS + bearer-token transport as every other LAN route.
