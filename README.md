# IntentMeans

[![Snyk security](https://snyk.io/test/github/simnova/intent-means/badge.svg)](https://app.snyk.io/org/simnova-6wCzKNVfj9q7qGJxaoqubs/project/bbca637d-aa96-4ad5-9b29-286fcec21da6)
[![SonarQube Cloud Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=simnova_intent-means&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=simnova_intent-means)
[![SonarQube Cloud Security Rating](https://sonarcloud.io/api/project_badges/measure?project=simnova_intent-means&metric=security_rating)](https://sonarcloud.io/dashboard?id=simnova_intent-means)
[![SonarQube Cloud Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=simnova_intent-means&metric=reliability_rating)](https://sonarcloud.io/dashboard?id=simnova_intent-means)
[![SonarQube Cloud Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=simnova_intent-means&metric=sqale_rating)](https://sonarcloud.io/dashboard?id=simnova_intent-means)

Standalone, project-agnostic service that anchors parallel development to human-owned Intent. This repository implements **Milestone 1 (M1)** from the locked [DESIGN.md](./DESIGN.md) specification.

M1 ships blocking Scope Gate enforcement on the default branch, `STOP_BUDGET` freezes, PR-pinned overrides, `/im` comment commands, the 5-state Decision engine, `delegated_closer`, Tasting Flights, and durable `merge_group_evaluations`.

M1.1 adds a hard default-branch protection prerequisite before `enforced` mode, plus advisory default-branch CI health tracking. CI health never gates merges.

Each registered repo also has a `workflow_mode`: `pr_gated` (the default) expects pull requests and flags unprotected default branches as `degraded`, while `trunk_direct` expects direct pushes to the default branch, is only allowed with `notify_only` enforcement, and logs each default-branch push as a `trunk_push_evaluated` event against active HardConstraints (fail-closed when the changed paths cannot be fully determined) instead of a `direct_push_fault`. Repo health and Intent Capsules report `workflow_mode` alongside the true default-branch protection status.

Evidence may carry an optional `environment_tier` (`offline_ci`, `local_gpu`, or `headset_live`) recording where a run happened. It is descriptive only — omitted is stored and returned as `null`, never inferred — and it certifies nothing: it never satisfies, relaxes or blocks any gate, constraint, role check, or `requires_review_surface` requirement, and it never changes `tier` or `review_surface`. Intent Capsules summarize tiered evidence in `evidence_by_environment` result counts when such evidence exists.

Bounded Contexts and Ubiquitous Language are first-class Intent-layer primitives. Owners upsert them over HTTP/MCP; `get_intent_context` returns path-prioritized `bounded_contexts` and `ubiquitous_language`. Local PGLite dogfood seeds OpenClinXR from the versioned `openclinxr-model-v4` charter (19 Outcomes, 27 Hard Constraints, 10 Bounded Contexts, 36 glossary terms, 5 agent personas, 5 open Decisions) and the IntentMeans self-model (`simnova/intent-means`) with UX Hard Constraints, six Bounded Contexts, and the canonical glossary.

## Workspace layout

```
apps/admin               Pure client-side Vite + React Admin UI (Field Instrument)
apps/api                 Next.js HTTP, MCP, webhook, cron, and SPA host routes
src/app                  Root re-exports so Grok Build detects the Next.js app
packages/kernel          Paths, RFC 8785 hashes, path_tree_sha, capsule, scope gate
packages/db              Migrations + PGLite / Postgres clients
packages/github          HMAC verification, GitHub App client, test fake
packages/engine          Auth, M0/M1 tools, webhook ingest, leased reconciliation
DESIGN.md                Locked v7 specification
```

## Toolchain

- **Node 26 LTS** (`.nvmrc` contains `26`; `engines.node` is `>=26.0.0`).
- **Rolldown 1.6** bundles workspace packages: `packages/kernel`, `packages/db`, `packages/github`, and `packages/engine` bundle JS to `dist/` with Rolldown (`rolldown -c rolldown.config.ts`), while TypeScript 7.1 emits `.d.ts`/`.d.ts.map` declarations only (`tsc -p tsconfig.build.json --emitDeclarationOnly`). Tests and consumers import only their public package interfaces (`@intentmeans/*`).
- **Turborepo cached compilation**: `turbo.json` caches `build`/`typecheck`/`test` outputs. `--affected` runs (`pnpm build:affected`, `pnpm typecheck:affected`, `pnpm test:affected`) rebuild/re-test only affected packages; editing a test file does not invalidate the build cache.
- **Separated public-interface tests**: all `*.test.ts` live under each workspace's `tests/` directory and import exclusively from exported package interfaces.

## Shared configuration and architecture rules

- **@intentmeans/config-typescript** (`packages/config-typescript`): shared TypeScript base (`/base`) and Node (`/node`) configs consumed via `extends` in every package and app tsconfig.
- **@intentmeans/config-rolldown** (`packages/config-rolldown`): shared Rolldown config helper (`createPackageRolldownConfig`) used by each workspace package's `rolldown.config.ts`.
- **@intentmeans/architecture-rules** (`packages/architecture-rules`): ArchUnit rules (archunit 2.3.0) enforced by `pnpm test`:
  - (A) no test-only public exports: every exported symbol imported by tests must also have a non-test consumer.
  - (B) no direct cross-package code references: use exported interfaces only; shared config packages are excepted.
  - (C) ArchUnit `projectFiles()` boundary & cycle rules: no circular dependencies and tests do not import internal `../src/` files.

## Dependency and dead-code hygiene

Run these locally (and in CI) to keep dependencies and dead code clean:

- `pnpm audit --audit-level=high` — fails on high/critical vulnerabilities.
- `pnpm knip` — fails on any unused file, dependency, or export.
- `pnpm run e18e` — `@e18e/cli` analysis; fails only on errors. Warnings and suggestions (e.g. transitive duplicate `postcss`) are advisory.

Thresholds: audit fails on high/critical; knip fails on any unused file/dependency/export; e18e fails only on errors, warnings/suggestions advisory.

`src/lib/health.ts` and `src/lib/runtime.ts` are one-line re-export shims that are part of the intentional root hosting shim layer (root re-exports so Grok Build detects the Next.js app). They are listed as root entry files in `knip.json` rather than deleted; deleting them risks the Grok Build deployment. The root workspace keeps its runtime dependencies (`@electric-sql/pglite`, `@intentmeans/*`) even though knip cannot see them directly, because they are compiled through `apps/api` sources re-exported by `src/app`; they are listed in `knip.json` under `ignoreDependencies` for the root workspace.

## AI-agent output and pre-commit hooks

Root scripts (`build`, `typecheck`, `lint`, `test`, `audit`, `knip`, `e18e`, and the `*:affected` variants) and each package's `build`/`test` script run through `scripts/agent-run.mjs`. The wrapper detects an AI coding agent with `std-env`'s `detectAgent()` — the same detector Vitest 5 uses (Claude Code, Cursor, OpenCode, Codex, Gemini, Copilot, and `AI_AGENT`) — plus a fallback for bare `CODEX=1` / `AGENT=1`. `INTENTMEANS_AGENT_OUTPUT=1` forces agent output and `INTENTMEANS_AGENT_OUTPUT=0` forces human output.

When an agent is detected, output is compacted automatically; humans and CI keep full output:

| Tool       | Agent-mode output                                                                             |
| ---------- | --------------------------------------------------------------------------------------------- |
| Turborepo  | `--ui=stream --output-logs=errors-only` (successful task logs hidden, failures shown in full) |
| Vitest     | `--reporter=agent` (same as Vitest's native agent default)                                    |
| Biome      | `--reporter=concise --diagnostic-level=error` (file, line, rule and message; errors only)     |
| Knip       | `--no-progress --reporter compact`                                                            |
| e18e       | `--quiet` (errors only; exit code unchanged)                                                  |
| Rolldown   | `--silent` (errors still printed)                                                             |
| pnpm audit | `--json` summarized to one line of severity counts plus any high/critical advisories          |

Git hooks live in `.githooks/`. `pnpm install` runs `prepare`, which sets `git config core.hooksPath .githooks` (or run `pnpm hooks:install`). `.githooks/pre-commit` runs every gate, fast-failing in this order: Biome lint, secrets, Knip, e18e, `pnpm audit --audit-level=high`, Snyk, typecheck, tests (including ArchUnit), and build (Rolldown packages, Next.js, migrations). Turborepo caching keeps repeat runs fast. e18e runs only when a `package.json`, `pnpm-lock.yaml` or `pnpm-workspace.yaml` is staged; CI runs it on every pull request. Tests and the build each wait for one of the machine's two heavy-job places (`pnpm machine:status` shows who holds them), so many commits at once do not time each other out. When no terminal is attached, as with an agent, a step that passes prints one line and a step that fails prints its output, up to 200 lines, plus the path of the full log. The secrets step scans the staged files on your machine with the SonarQube CLI, signed in once per machine (`brew install sonarqube-cli`, then `sonar auth login`). Without it the step prints SKIPPED and the commit goes on. It leaves out secrets in files the CLI recognizes as tests. Bugs and vulnerabilities are checked by SonarQube on the pull request. The Snyk step (`npm install -g snyk`, then `snyk auth`) scans dependencies when a package file is staged and code when source is. It uploads the source to Snyk, as CI does, and also prints SKIPPED when it cannot run. Medium and high findings in the code fail the check, unless a reviewed finding is listed with its reason in `.snyk-code-exceptions.json`. The coverage step applies SonarQube's rule to the lines the branch adds: once the branch adds 20 lines of code, tests included, 80% of the new lines and branches that need a test must have one. It lists the lines that are not. The hook uses the same scripts, so agent commits get agent-mode output. Under mise the hook runs the gates through the `packageManager`-pinned pnpm (`corepack pnpm`) and puts a temporary `pnpm` shim first on `PATH`, so nested bare `pnpm` calls — turbo package scripts, `pnpm --filter` in the build script, `pnpm audit` through `scripts/agent-run.mjs` — resolve to the pinned version instead of whatever pnpm the ambient `PATH` serves.

## Quickstart (PGLite, no external database)

```bash
pnpm install
export INTENTMEANS_USE_PGLITE=1
# Local dogfood endpoints (/api/dev/*) are off by default; opt in explicitly to use them:
export INTENTMEANS_DEV_UI=1
# Local fake GitHub stub for exercising create_project / dogfood GitHub flows
# without a real GitHub OAuth token. PGLite alone does not enable it:
export INTENTMEANS_LOCAL_GITHUB_FAKE=1
export GITHUB_WEBHOOK_SECRET=dev-webhook-secret
# The development fallback is used only when this opt-in is set and GITHUB_WEBHOOK_SECRET is unset.
# export INTENTMEANS_ALLOW_DEV_WEBHOOK_SECRET=1
pnpm --filter @intentmeans/api dev
# In a second terminal, start the Vite Admin UI with API proxy:
pnpm --filter @intentmeans/admin dev
```

- Admin UI: `http://localhost:5173` (Vite) or `http://localhost:3000` after `pnpm build`
- Health: `GET http://localhost:3000/api/health`
- MCP: `POST http://localhost:3000/api/mcp` and `POST http://localhost:3000/mcp`
- HTTP tools: `POST http://localhost:3000/v1/<tool>` (`POST /v1/context` aliases `get_intent_context`)
- Webhook: `POST http://localhost:3000/api/github/webhook`
- Cron: `GET http://localhost:3000/api/cron/reconcile`
- Local dogfood bootstrap: `GET http://localhost:3000/api/dev/bootstrap` (off by default — PGLite / non-production alone no longer enables it; set `INTENTMEANS_DEV_UI=1` explicitly, or configure `INTENTMEANS_OPERATOR_SECRET` and send the matching `X-Operator-Secret` header; `INTENTMEANS_DEV_UI=0` forces it off. When enabled, seeds OpenClinXR v4 and the IntentMeans self-model)
- Local OpenCloudXR seed: `POST http://localhost:3000/api/dev/seed-opencloudxr` (same gate as bootstrap, mints no tokens) installs the standalone `prj_opencloudxr` project. If another project already holds `simnova/open-cloudxr`, it reports `held_by_other_project` and leaves that registration alone; the owner moves it with `unregister_repo`, then `register_repo` with `workflow_mode: "trunk_direct"`.
- Local dev servers bind to loopback: the API `dev`/`start` scripts, the root `start` script, and the Vite admin dev/preview servers all use `127.0.0.1`

The Admin UI is a pure client-side Vite SPA. `/` serves the static bundle and client routes fall back to `index.html`. `/api/*`, `/v1/*`, and `/mcp` stay on the Next.js host. Serving `/` does not run the health/database check; that work stays on `GET /api/health`.

Create a project with a GitHub OAuth token:

```bash
curl -s http://localhost:3000/v1/create_project \
  -H 'content-type: application/json' \
  -d '{"name":"Demo","github_oauth_token":"<github-oauth-token>"}'
```

If `INTENTMEANS_OPERATOR_SECRET` is set, also send `X-Operator-Secret`. In production the operator secret is required.

`INTENTMEANS_LOCAL_GITHUB_FAKE=1` is a local-only stub for exercising `create_project` without a GitHub OAuth token. It is the explicit opt-in for the fake GitHub client: PGLite (`INTENTMEANS_USE_PGLITE=1`) or `INTENTMEANS_DEV_UI=1` alone no longer enables it, so built-in fake credentials such as `local-oauth` do not mint a token unless this flag is set. The published host ignores it, and it is also ignored when a GitHub App is configured.

`claim_branch_scope` responses include an `overlaps` array (and `warnings` with the same entries) listing active scopes on other branches whose paths overlap the claimed paths. Each entry contains `scope_id`, `branch`, `paths`, `holder_id`, `principal_id`, and `shared_paths` (the exact overlapping claimed/advisory paths). When there is no overlap the array is empty. Optional `advisory_paths` (coordination-only; may fall outside the outcome watch paths; never read by the scope gate), `expires_at`, `base_sha` and `host` are stored on the claim. Owners can enable claims per project with `upsert_profile({branch_claims_enabled: true})`; note that reseeding resets the flag to the seed default.

Plain capsules may carry an etag-only `session_ref` when it fits the token budget; it is omitted when the session block itself is present. Pass `include_session: true` once per session to also receive the untrimmed `session` block (full `purpose`, `end_state`, `forbidden`, `unlocked`, and provisional owner-recorded operating means) with its own etag and `approx_tokens`; building the block warns when it exceeds 1,800 approx tokens. In that mode the task capsule defers those four fields to the block (`deferred` lists their names), `truncated` refers to task content only, and `truncated_legacy` keeps the previous meaning. `related_constraints` and `related_constraint_ids` appear only when no constraint matched (top five considered, labelled `same_bounded_context`, `path_matched: false`, verbatim invariant) and never affect matched constraints, totals, coverage, decisions or gates; in plain capsules ids are listed first and verbatim text is added only while it fits, while in session mode the top five are always included verbatim outside the 1,500 task budget with their size reported separately in `related_constraints_tokens` (not counted within 1,500). `related_contexts` is a sorted list of unique declared neighbour context keys, `context_keys` can request a named context, and `active_work` lists overlapping peer claims with exact shared paths (at most five per peer, plus `shared_omitted`; the viewer's own entry is reduced to `branch`, `mine` and `stale`). Under budget pressure a `branch_scopes` row may be replaced by the matching `active_work` entry (a row is removed only when `active_work` shows the same repo and branch, and the removal is marked in `budget_trimmed`), so read both fields: a peer claim may appear in either list. Operating means are recorded with `record_note` (`kind: 'means'`, owner only; latest per `means_key` wins). Claim coordination fields are validated: `base_sha` must be hex, `host` a simple slug, `external_ref` at most 128 characters, `branch` at most 255 characters, and each `paths`/`advisory_paths` entry at most 512 characters; a re-claim with explicit `expires_at: null` clears the expiry.

Advisory list caps: `forbidden` and `unlocked` accept up to 25 entries.

Point one PGLite data directory at exactly one server process: two open instances on the same directory corrupt it. The shared client used by the API and health checks guards this in-process, but a second server process must use a different directory. For local PGLite pilots, set `NEXT_EXIT_TIMEOUT_MS=5000` so the clean shutdown can finish; correctness does not depend on it.

Path-filtered Intent Capsules carry additive totals (`total_forbidden`, `total_unlocked`, `total_bounded_contexts`, `total_glossary_terms`) and `constraint_coverage` (`requested_paths` / `matched_paths`, present only when `paths` is given). Read empty lists against their totals: `forbidden: []` with a positive `total_forbidden` means the entries were trimmed for the token budget, while a zero total is genuinely empty. Zero matched constraint paths means no constraint is linked to those paths, not that the change is unconstrained. When a capsule is trimmed, matched-context glossary terms that do not fit as full entries appear in `glossary_aliases` (canonical term to its forbidden aliases); terms in `ubiquitous_language` always carry their complete definition and never a partial one. Rule text (constraint invariants, outcome observables/proofs) is never shortened; a capsule whose rules alone exceed the budget returns over budget rather than cut rules.

Owner-only telemetry (`get_telemetry_summary`) classifies each stored call at read time as `setup` (project/intent administration, including calls made with a card id), `card_runs` (any other call carrying a card id), or `unattributed` (everything else). Each block carries the usual summary fields plus `errors_by_code`, with `availability: null` for an empty block; `card_runs.availability` is the pilot metric and the top-level fields are unchanged. Unauthenticated calls are not counted: a failed authentication has no project, so its card id is unverified and excluded from the owner view — harnesses must log 401s client-side.

For local fake mode, `INTENTMEANS_LOCAL_FAKE_REPOS` may be set to a JSON array of fake repositories. Each entry has `id`, `full_name`, optional `default_branch`, optional `refs` (map of ref name to commit SHA), and optional `installation_id`:

```json
[
  {
    "id": 11,
    "full_name": "simnova/demo",
    "default_branch": "main",
    "refs": { "main": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  }
]
```

## Tests (PGLite)

CI and local tests use in-memory PGLite. No Neon or Docker database is required.

```bash
pnpm typecheck
pnpm lint
pnpm test
```

Package-level:

```bash
pnpm --filter @intentmeans/kernel test
pnpm --filter @intentmeans/db test
pnpm --filter @intentmeans/engine test
```

## Combining parallel insertions (opt-in)

`pnpm merge:combine` (`node scripts/combine-insertions.mjs`) helps integrate two parallel branches when both branches independently **inserted** different code at the same place. It is opt-in, never commits, and resolves a diff3 conflict section only when the base section is empty, both sides are non-empty, neither side redeclares a name or repeats a non-trivial line from the other side, and both sides are bracket/string balanced. Bare `export * from …` re-exports on both sides always conflict, since their exported names are unknown. Identical insertions keep one copy. Everything else — modified or deleted base lines, duplicate declarations, unbalanced insertions, merge-style conflicts without a base section, and files outside `.ts .tsx .js .jsx .mts .cts .mjs .cjs .go .json` — stays conflicted with its markers for a human or agent. For JSON files, disjoint object keys or array items combine, including the append case where the only base change is the added trailing comma; duplicate keys are refused. The whole file is all-or-nothing and must pass `JSON.parse`; `package-lock.json` / `npm-shrinkwrap.json` stay conflicted. The pure parser/combiner is `combineDiff3Insertions` / `parseDiff3Conflicts` in `@intentmeans/kernel` (`packages/kernel/src/merge-insertions.ts`); the CLI supplies the git glue (`git merge-file --diff3` from index stages, or `git merge-tree` for replay).

```bash
# Inside a conflicted merge (MERGE_HEAD, or SQUASH_MSG after `git merge --squash`): resolve safe sections, git-add fully resolved files
node scripts/combine-insertions.mjs [--dry-run] [--order auto|ours-first|theirs-first] [--json]

# Replay ours vs theirs without checkout/merge/refs changes; optionally write resolved contents
node scripts/combine-insertions.mjs --replay <ours-commit> <theirs-commit> [--repo path] [--out dir]
```

Both modes print a JSON summary (files examined, sections total/resolved/left, per-file details) and exit `0` when no sections remain, `1` when some remain, `2` on usage error. Default order is `auto`: the side whose first non-blank line sorts first by code-unit comparison goes first, so the result does not depend on which branch was merged first.

## Integrating parallel branches

`pnpm run integrate:parallel` (`node scripts/integrate-parallel.mjs`) merges several finished branches into the checked-out branch of any git repository, then runs that repository's full test command once under a cross-process lock.

```bash
pnpm run integrate:parallel --repo ../my-app --refs feat/a,feat/b,feat/c \
  --prepare "pnpm run generate" --test-cmd "pnpm test" --min-tests 50
```

| Mode              | Commits                                                                                      | Prepare and hook runs        |
| ----------------- | -------------------------------------------------------------------------------------------- | ---------------------------- |
| `batch` (default) | one commit containing every branch, with an `Integrated-Ref: <ref> <sha>` trailer per branch | once, over the combined diff |
| `per-branch`      | one `--no-ff` merge commit per branch                                                        | once per branch              |

Batch commits have a single parent, so git does not record the branches as merged; use `per-branch` when you need that ancestry.

Settings can live in `<repo>/.intentmeans/integrate.json` (loaded automatically) or a `--config` file; CLI flags win. `testCountPatterns` is available only there.

```json
{
  "refs": ["feat/a", "feat/b"],
  "mode": "batch",
  "prepareCommands": ["pnpm run generate"],
  "fullTestCommand": "pnpm test",
  "minTestCount": 50,
  "lockTimeoutMs": 1800000,
  "testCountPatterns": ["^ran (\\d+) specs"]
}
```

- **Before changing anything** it requires a clean working tree, a branch checked out (detached HEAD is refused, so the integration commit is always reachable from a branch), and resolves every ref. `--dry-run` stops there.
- **Conflicts** go to the insertion combiner above. Anything it cannot prove safe stops the run with the markers in place. Standalone, the combiner also refuses to overwrite a conflicted file whose working copy no longer matches its index stages (manual edits are never silently destroyed), and writes never follow symlinked paths outside the repo or `--out`.
- **Prepare commands** regenerate files the hooks need. Their output must be gitignored, or staged by the command itself; otherwise the run stops, because the tests would not match the commit.
- **Hooks are never disabled by the tool itself**: it never passes `--no-verify`/`git commit -n`, sets `HUSKY=0`, or overrides `core.hooksPath`, and configured commands containing those literal bypass forms are refused. Whether hooks exist and run is the repository's own git configuration (`core.hooksPath`, `.git/hooks`) — a configured `hooksPath` is the operator's choice, and repositories without hooks simply commit without them. Note that shell commands from an auto-loaded `integrate.json` are trusted operator input, like any shell command.
- **The zero-test guard** fails a test command that exits `0` when fewer than `--min-tests` (default 1) executed tests can be found in its output. Vitest, Jest, `node --test`, and pytest summaries are recognized as test counts. The OpenClinXR spine gate (`--test-cmd "pnpm spine"`) prints no test counts on stdout, so its per-check counters (`selectedTestFiles=`, `ranTestFiles=`, `python: N files`) are summed as explicitly labelled **file-count evidence** (`spine-files`): the guard compares `--min-tests` against that file count, and reports never present it as a literal test count. Custom `testCountPatterns` (capture group 1, or a named `count` group, is the count; all matches sum) are length-capped and checked for backtracking-prone nested quantifiers before use. Custom patterns also run under a 1 s execution timeout; a pattern that times out is ignored with a warning, and parsing falls through to the next pattern or the builtin summaries.
- **The lock** defaults to a directory in the git common dir, shared by all worktrees of the repository. Point `--lock-path` at a shared path to serialize across repositories. A lock whose owner process has died on the same host is recovered automatically, as are ownerless/corrupt locks and orphaned recovery mutexes once they are older than a short grace period. Each run also takes a per-worktree lock (`intent-means-integrate.lock` in that worktree's git dir) before preflight; a concurrent run in the same worktree fails fast with exit 2 naming the holder's pid and host instead of waiting. If HEAD moves outside the run (for example an external commit on the branch during prepare or batch staging), the run aborts before committing rather than committing on top of the moved HEAD.
- **Failures** stop immediately and never reset, stash, or abort: merged work stays staged or committed. The JSON report (`--report`, default `<git dir>/intentmeans-integrate-report.json`) records the stage, timings, and a recovery hint. The report is written atomically and refreshed at each stage; `status: "running"` in a leftover file means the run was killed.

Exit codes: `0` success, `1` failure, `2` usage, config, or preflight refusal (nothing changed), `3` unresolved conflict, `4` lock timeout, `130`/`143` interrupted. If the process is killed with `SIGKILL` during a batch merge, HEAD may be left detached; reattach it with `git symbolic-ref HEAD refs/heads/<branch>`, which keeps the staged work.

## Production: Grok Build + Postgres

Grok Build publishes this repo as a Next.js app from the repository root. `cursor-app.json` declares Postgres; the platform sets `DATABASE_URL` at build and runtime. `pnpm build` runs `next build` and then `scripts/migrate.mjs`, which applies `packages/db/migrations/*.sql` under an advisory lock. The API also migrates on first connection.

Production never falls back to PGLite. If `DATABASE_URL` is missing, `/api/health` returns 503 and tool, webhook, and cron requests fail.

The site must be published as **public**. GitHub webhooks and coding agents cannot complete a Grok sign-in. Private data stays behind IntentMeans auth: bearer tokens, webhook HMAC, cron secret, and the operator secret.

1. Publish from Grok Build and choose public visibility so `/api/github/webhook` is reachable.
2. Leave `INTENTMEANS_USE_PGLITE` unset. Production requires `DATABASE_URL`.
3. Set `INTENTMEANS_OPERATOR_SECRET`, `CRON_SECRET`, and `GITHUB_WEBHOOK_SECRET`. In production, `create_project` is refused unless the operator secret is set and sent as `X-Operator-Secret`.
4. Create the GitHub App below, then install it on managed repositories and call `register_repo`. Do not enable enforcement until you intend to; new repos stay `notify_only`.
5. `vercel.json` schedules `GET /api/cron/reconcile` every 2 minutes. The host must send `Authorization: Bearer $CRON_SECRET`. If a host does not run `vercel.json` crons, point an external scheduler at that URL on the same cadence.

### GitHub App settings

| Setting                | Value                                                                                                                                                                                    |
| :--------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook URL            | `https://<deployment>/api/github/webhook`                                                                                                                                                |
| Webhook secret         | same value as `GITHUB_WEBHOOK_SECRET`                                                                                                                                                    |
| Repository permissions | **Contents: Read**, **Pull requests: Read**, **Checks: Read & write**, **Administration: Read**, **Issues: Read & write**, **Metadata: Read**, **Actions: Read**, **Merge queues: Read** |
| Subscribe to events    | `pull_request`, `push`, `repository`, `delete`, `merge_group`, `check_suite`, `workflow_run`, `issue_comment`                                                                            |

`Contents` and `Pull requests` are required for `path_tree_sha` and PR file listing. `Checks` posts `IntentMeans / Scope Gate`. `Administration` reads classic branch protection and rulesets. `Issues` posts `/im` command replies. `Actions` reads workflow runs for advisory default-branch CI health. `Merge queues` reads merge-group state. The App can start before these credentials exist; `/api/health` then reports GitHub as not configured.

## Admin UI access

Signed-in GitHub users can read the State Map at `/map` for projects where they have an active IntentMeans membership. Repository read access alone does not grant access. Use `/map?project=<id>` to open a specific project. The map opens a sole membership automatically and offers a choice for multiple memberships. This session access is read-only and limited to the State Map among the console screens.

Local dogfood mode is off by default: `INTENTMEANS_USE_PGLITE=1` or a non-production `NODE_ENV` alone no longer enables it — set `INTENTMEANS_DEV_UI=1` explicitly, or configure `INTENTMEANS_OPERATOR_SECRET` and send the matching `X-Operator-Secret` header (`INTENTMEANS_DEV_UI=0` forces it off; on the published host and in production the operator secret is always required). When enabled it seeds the OpenClinXR v4 IntentMeans model so Org Engineer, Delegated Closer, and Project Owner flows can be exercised before GitHub OAuth secrets exist. Dogfood tokens are minted at runtime. The same bootstrap also seeds the IntentMeans self-model so Charter and State Map can inspect this repository's Bounded Contexts and Ubiquitous Language. Local dev servers bind to `127.0.0.1` (API `dev`/`start`, root `start`, and the Vite admin dev/preview servers).

### Closer review

The Closer reviews one open PR at one commit. The first look at a PR pins its head SHA for that PR only. If the head moves, sealing is blocked until the closer re-pins, which discards the verdict formed on the old commit.

- One verdict can cover several touched constraints, but only the ones the closer ticks. Constraints outside `closer_scope`, or whose surface accepts no evidence kind, are shown and never submitted.
- Each ticked constraint is a separate `record_evidence` write, and the head is re-checked before each one. Writes are not atomic: those that succeed stand.
- After a partial failure, the page names every constraint that was not recorded, and a retry sends only those. A moved head stops all remaining writes.
- Each constraint has its own receipt and its own green state. There is no combined green. Constraints without watched paths are project-wide, so their verdicts carry no repo or SHA and never turn green.

## On-Mac MCP setup

Coding agents connect with a worker bearer token. Remote Streamable HTTP / SSE:

```json
{
  "mcpServers": {
    "intentmeans": {
      "url": "https://<deployment>/mcp",
      "headers": { "Authorization": "Bearer <worker-token>" }
    }
  }
}
```

Local stdio bridge (Claude Desktop, Codex, Grok, OpenCode, Antigravity):

```json
{
  "mcpServers": {
    "intentmeans": {
      "command": "node",
      "args": ["scripts/mcp-stdio.mjs"],
      "env": {
        "INTENTMEANS_MCP_URL": "http://127.0.0.1:3000/api/mcp",
        "INTENTMEANS_TOKEN": "<worker-token>"
      }
    }
  }
}
```

Agents announce personality and capabilities on `initialize` (`params.intentmeans` or `clientInfo`) or by calling `intentmeans_register_agent_persona` with `agent_id`, `display_name`, `harness`, `model`, `personality`, and `capabilities`. The Admin UI renders those contributors as hollow `AUTOMATED · UNSEALED` sockets, never as Signal Green human verdicts.

### Environment variables

| Variable                                    | Purpose                                                                                                         |
| :------------------------------------------ | :-------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                              | Postgres connection string (production; set by Grok Build when declared)                                        |
| `DATABASE_URL_UNPOOLED`                     | Optional direct URL for build-time migrations                                                                   |
| `INTENTMEANS_USE_PGLITE`                    | Set to `1` for local PGLite only (does not by itself enable dogfood or the fake GitHub stub)                    |
| `INTENTMEANS_DEV_UI`                        | Set to `1` to explicitly enable local dogfood dev endpoints; `0` forces them off                                |
| `INTENTMEANS_LOCAL_GITHUB_FAKE`             | Set to `1` to explicitly enable the local fake GitHub stub; ignored on the published host                       |
| `INTENTMEANS_PGLITE_DATA_DIR`               | Optional on-disk PGLite directory (default in-memory when unset during tests); one directory per server process |
| `NEXT_EXIT_TIMEOUT_MS`                      | Local PGLite pilots: `5000` recommended so clean DB shutdown can finish on SIGTERM                              |
| `GITHUB_APP_ID`                             | GitHub App ID                                                                                                   |
| `GITHUB_APP_PRIVATE_KEY`                    | GitHub App PEM private key (`\n` escaped)                                                                       |
| `GITHUB_WEBHOOK_SECRET`                     | HMAC secret for `X-Hub-Signature-256` (required in production)                                                  |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth app credentials for hosted bootstrap                                                               |
| `INTENTMEANS_SESSION_SECRET`                | Encrypts UI session OAuth tokens; falls back to `GITHUB_CLIENT_SECRET` if unset/blank; rotating signs users out |
| `INTENTMEANS_OPERATOR_SECRET`               | Required in production for `create_project`                                                                     |
| `CRON_SECRET`                               | Bearer secret for `/api/cron/reconcile` (required in production)                                                |

`project_repos.enforcement_status` defaults to `notify_only`. After `set_enforcement_status('enforced')`, default-branch PRs post `failure` for `spill`, `fault`, or `pending` proof. Feature branches stay advisory.

`set_enforcement_status('enforced')` returns `422 DEFAULT_BRANCH_UNPROTECTED` unless the default branch requires pull requests (classic protection or an active ruleset). `get_repo_status` and the Intent Capsule expose `default_branch_protection` and advisory `default_branch_ci`.

## License

MIT. See [LICENSE](LICENSE).
