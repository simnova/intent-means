# IntentMeans — Architecture & MVP Specification (v7 — Locked for M0/M1 Build)

> Locked M0/M1 build specification for IntentMeans: a standalone, project-agnostic service anchoring parallel development to human-owned Intent, gating merges on two orthogonal axes (scope and native-OID real-surface proof) via a durable Postgres reconciliation loop, with zero files added to any repository.

---

## 1. Core Concepts, Actors & State Machines

**Kernel vs. Domain Profile (Locked for M0/M1 Build):** IntentMeans separates a project-agnostic Kernel (Intent, Constraints, Decisions, Native-OID `path_tree_sha` Proof, Durable Branch Scopes, Principal-Level STOP_BUDGET, and the Two-Axis PR Scope Gate) from a per-project Domain Profile (real surfaces, accepted evidence kinds, path groups, scope budgets, and bot policies). No project-specific logic lives in Kernel code.

### 1.1 Core Nouns
| Term | Definition |
| :--- | :--- |
| `Intent` | Human-owned, atomically versioned project intent: Purpose, EndState, Outcomes, HardConstraints, and capsule-advisory Forbidden/Unlocked lists. |
| `Outcome` | One user-visible observable change plus its human-readable advisory `proof` description (merge gating belongs strictly to `HardConstraint`s, `Decision`s, and scope budgets), optional `watch_paths`, optional `surface`, and immutable ID + RFC 8785 `definition_sha256`. |
| `HardConstraint` | Binary invariant with repo-qualified `watch_paths`, nullable `surface` (referencing `profile.surfaces[].id`), `blocks_merge` flag (used ONLY when `watch_paths` is empty), and RFC 8785 `definition_sha256`. Only active constraints with `surface != null` gate merges; `surface == null` constraints are strictly capsule-advisory. |
| `Decision` | Unified choice primitive (ships in M1): 1 contender is a ruling (`<id>:opt-1`); 2+ contenders with hard `budget.max_rounds` is a cage-match. Contender IDs are unique per project (`<decision_id>:opt-N`, 1-indexed). |
| `Evidence` | Append-only artifact reference ordered by monotonic `seq BIGSERIAL`, anchored to `(watch_tree_sha, definition_sha256)` for code constraints (or `definition_sha256` for pathless non-code constraints), with authority `tier`, `kind`, `uri`, and optional `content_sha256` artifact digest. |
| `Real Surface` | Target environment or human authority where truth is verified (e.g., on-device hardware run, clinical reviewer), declared once in `projects.profile.surfaces`. |
| `Agent Harness` | Offline, automated, or agent-graded checks. Advisory only; NEVER satisfies or invalidates any merge-gating `HardConstraint` or certifies a `Decision`. |
| `BranchScope` | Durable record (shipped from M0) binding an open in-repo `(project_id, github_repo_id, branch)` to an active `outcome_id`, `paths[]` (validated subset of Outcome `watch_paths` for that repo), and optional `decision_id` + `contender_id`. |
| `ExplorationException` | Two non-overlapping owner-granted primitives (no logical-OR merging): (1) `pr_override` (PR-pinned, unified with `/im promote sha:<hex>`, only primitive allowed `waive_proof` or `allow_protected_deletions`); (2) standing scope-budget exception (`paths` or `outcome`, widens budgets only). |
| `STOP_BUDGET` | Durable principal-level freeze (`principals.frozen_at`) triggered ONLY by worker-caused `fault`s on non-fork `default_branch` PRs when `enforcement_status != 'notify_only'`. Blocks `claim_branch_scope` (`409 FROZEN`) and faults that principal's open PRs until owner `/im unfreeze principal:<id>` (sets `unfrozen_at` to prevent self-re-freeze). |
| `Capsule` | Compact, deterministic context slice returned by `get_intent_context` with hard cardinality caps on every array, `truncated` indicator, and RFC 8785 `ETag` caching. |
| `Tasting Flight` | Batched review queue grouped by `surface`, showing `awaiting_real_surface` Decisions, open `pr_evaluations` with `scope_status = 'ok' AND proof_status = 'pending'`, and pending `merge_group_evaluations`. |

### 1.2 Actors & State Machines
| Actor / Entity | Authority or Lifecycle |
| :--- | :--- |
| `owner` (1+ per project) | Human project owner (authenticated via GitHub OAuth on bootstrap; immutable `github_user_id`). Writes control plane (`upsert_profile`, `register_repo`, `unregister_repo`, `set_enforcement_status`, principals/tokens, `unfreeze_principal`, `promote_pr`, `reevaluate_pr`), Intent, exceptions, `claim_branch_scope`, `decision`, `select_winner`, and `real_surface_verdict` (or downgraded `agent_harness`). |
| `delegated_closer` (M1+) | Non-owner verifier (unique active `github_user_id` per project). Reads capsules and Tasting Flights; submits `real_surface_verdict` and calls `select_winner` strictly within owner-assigned `closer_scope`. Cannot mutate Intent, profile, exceptions, or `waive_proof`. |
| `worker` | Coding agent, IDE assistant, or bot (1 principal per concurrent agent; may share a machine `github_user_id` across worker principals). Reads capsules, claims/releases branch scopes, submits `agent_harness` evidence, opens/finishes Decisions, and marks `provisional_contender_id`. |
| GitHub App service | Internal IntentMeans webhook & cron runner (not a bearer token). Verifies HMAC, atomically enqueues `pr_evaluations` / `merge_group_evaluations`, leases work with `lease_owner`/`leased_until`, executes GraphQL OIDs outside DB tx, CAS-writes DB before updating `check_run_id`, and audits branch protection. |
| `Decision` (5 states) | `open` → `awaiting_real_surface` → `certified` \| `revisit_flagged` → `open` (reopen) \| `retired`. `mark_provisional` sets `provisional_contender_id` (adds `UNVERIFIED_REAL_SURFACE` capsule badge only; never waives proof on `default_branch`). |
| `BranchScope` | Open while `closed_at IS NULL`; closed on non-fork `pull_request.closed` (iff no other open in-repo PR uses the branch), `delete` branch webhook, or `release_branch_scope` (when no open PR exists). Reopened on `pull_request.reopened` if no other open scope holds that branch. |

Evidence `environment_tier` (`offline_ci` | `local_gpu` | `headset_live`) is descriptive only: omitted is stored and returned as `NULL`, never inferred, and it certifies nothing — it never satisfies, relaxes or blocks any gate, constraint, role check, or `requires_review_surface` requirement, and never changes `tier` or `review_surface`.

---

## 2. Architecture, GitHub App Contract & M0→M1 Cutover

- **Hosting & DB:** Hosted from M0 on Vercel + Neon Postgres (reference deployment; PGLite strictly for local dev and CI tests). Required runtime: HTTPS webhook endpoint, transactional Postgres, 1–5 min cron runner (leased reconciliation, branch-protection audit, 7-day `webhook_deliveries` purge, M2 `on_ttl` sweep), and secret storage.
- **Zero-repo-files:** Zero IntentMeans files are committed inside any managed repository.
- **Authenticated bootstrap & repo registration:** `create_project` / `intentmeans init` requires authenticated GitHub OAuth (or device flow) + operator secret (if hosted), binding `owner_github_user_id` to the verified GitHub user, and atomically provisions project, validated profile, first owner principal, 90-day token, and static `intentmeans.skill.md` (zero secrets). `register_repo` verifies admin rights using the owner's GitHub OAuth token and verifies `installation_id` owns `github_repo_id`, deriving `repo_full_name` and `default_branch` from GitHub (same-project re-registration is idempotent; archived repos can be re-registered via partial unique index). Every `register_repo` call then loads the repo's already-open PRs (see `register_repo` in the tool table), because webhooks only report PRs that change after registration. Webhooks `repository.renamed`, `repository.transferred`, and `repository.edited` refresh repo metadata.
- **Durable leased reconciliation loop & post-CAS check posting:** Webhook ingress verifies `X-Hub-Signature-256`. Unregistered repos log to `unregistered_deliveries` and return `202`. Registered repos run ONE atomic tx: insert `webhook_deliveries` + upsert `pr_evaluations(..., scope_status=NULL, proof_status=NULL, needs_eval=true, eval_generation=eval_generation+1, next_run_at=now())` (draft PRs are evaluated normally) → return `202` → kick best-effort async pass. Workers claim rows in a short tx (`UPDATE ... SET lease_owner=$id, leased_until=now()+interval '2m' WHERE needs_eval=true AND next_run_at<=now() AND (leased_until IS NULL OR leased_until<now()) FOR UPDATE SKIP LOCKED`), run GitHub APIs (PR files endpoint, 3,000-file cap → `GITHUB_CAP_EXCEEDED`) outside the DB tx, CAS-update DB (`WHERE eval_generation=$gen AND lease_owner=$id`), and ONLY AFTER CAS succeeds post/update `check_run_id` (on CAS failure, keep `needs_eval=true`). Exponential backoff: `30s * 2^attempts` capped at 15m; after `attempts >= 5`, log `dead_letter` event and alert owner. On API failure: `notify_only` posts `success` (`GITHUB_UNAVAILABLE`); `enforced`/`unprotected` posts `action_required` and retries.
- **Direct-push classification:** On `push` to `default_branch`: (a) enqueue all open PRs targeting `default_branch` for re-evaluation; (b) classify by checking the push tip `after` SHA (or, for a commit with two or more parents, any parent except the first and except `payload.before`, which together identify the previous branch tip — e.g. a local `git pull` merge whose second parent is only that tip) against merged PRs' `merge_commit_sha` (handles merge-commit, squash-merge, and rebase-and-merge cleanly; retries once after 10s to avoid PR-close webhook race); unassociated direct pushes log `direct_push_fault` and alert owner. For a repo in `trunk_direct` workflow mode, direct pushes to the default branch are expected instead: no merged-PR classification, retry, or `direct_push_fault`; the push is evaluated against active HardConstraints (from trustworthy payload commits, a GitHub compare, or commit files) and logged as `trunk_push_evaluated`, failing closed (`hard_constraint_touched: true`) when evaluation is incomplete and a blocking constraint watches the repo.
- **M0 → M1 cutover (`set_enforcement_status`):** Owner calls `set_enforcement_status({ enforcement_status: 'enforced' })`, which runs the GitHub API branch-protection audit across ALL non-archived `project_repos` in the project: verifies `default_branch` pins required check `IntentMeans / Scope Gate` to IntentMeans's exact `app_id`, requires branches to be up to date, enforces for administrators (no bypass), and blocks force-pushes/deletions/direct pushes. Only when all repos pass does it flip `enforcement_status = 'enforced'` (and enqueue open PRs in the same tx). If any subsequent scheduled audit fails, IntentMeans flips that repo to `unprotected` (continuing to post full `failure`/`success` conclusions — never degrading to `notify_only`), logs `enforcement_changed`, and alerts owner; owner recovers via `set_enforcement_status` once fixed.

---

## 3. Trust Boundary, Principals & `/im` Commands

| Role | Scope | Allowed Writes | Hard Prohibitions |
| :--- | :--- | :--- | :--- |
| `owner` | 1 project | Control plane (`upsert_profile`, `register_repo`, `unregister_repo`, `set_enforcement_status`, principals/tokens, `unfreeze_principal`, `promote_pr`, `reevaluate_pr`), Intent CRUD, exceptions, `claim_branch_scope`/`release_branch_scope`, `decision` (all actions incl. `flag_revisit` & `retire`), `select_winner`, `real_surface_verdict` (or downgraded `agent_harness`), `record_note` | None within project |
| `delegated_closer` (M1+) | 1 project + `closer_scope` | `real_surface_verdict` on assigned `constraint_ids` (with surface `accepted_kinds`), `select_winner` iff `decision.surface ∈ surfaces` AND `decision.constraint_ids` is non-empty AND `decision.constraint_ids ⊆ constraint_ids` | Cannot mutate Intent/profile, grant exceptions, enable `waive_proof`, or act outside `closer_scope` (`403 FORBIDDEN_SCOPE`) |
| `worker` | 1 project | `claim_branch_scope`, `release_branch_scope`, `agent_harness` evidence (server-stamped), `record_note`, `decision` (`open` / `finish` / `mark_provisional` / `reopen`) | Cannot set `tier = real_surface_verdict`, mutate Intent/profile, grant exceptions, call `select_winner`, `flag_revisit`, `retire`, or run `/im` commands |

- **Auth, MCP role-filtering & DB isolation:** HTTP uses `Authorization: Bearer <token>`. Every project-scoped table uses composite PK `(project_id, id)` and composite FKs. MCP `tools/list` exposes only worker tools (M0: 4 tools — `get_intent_context`, `claim_branch_scope`, `release_branch_scope`, `record_evidence`; M1 adds `decision`, `get_decision`, `record_note` → 7; M2 adds `check_alignment` → 8). Revoked tokens OR revoked principals return `401 UNAUTHORIZED` (historical append-only evidence remains valid; newer `seq` supersedes). Tasting Flight UI authenticates via GitHub OAuth mapped to active `owner`/`delegated_closer` `github_user_id`.
- **Webhook-authenticated actors & bot provenance (no per-commit walking):** Actors are verified strictly from GitHub-authenticated webhook IDs (`pull_request.user.id` and `sender.id` on `push`/`synchronize` — never unsigned commit emails or `web-flow`). Authorized actors on a scoped PR are `{scope.holder.github_user_id, active owners, allowlisted_bots}`; any other actor triggers `SCOPE_IDENTITY_MISMATCH`. Owner exemption (scope axis only; never waives `proof_status`) applies iff both `pr_author_gh_id` and `last_sender_gh_id` match an active `owner`. Allowlisted bots (matched by immutable `github_user_id`, in-repo only) get implicit provenance bound to their configured `outcome_id.watch_paths` + profile budgets without needing a `branch_scopes` row, while remaining subject to `protected_deletions` and `proof_status`.
- **Evidence addressing & `target_type × tier` matrix:** `constraint` (code) requires `(github_repo_id, head_sha)` and server computes `watch_tree_sha` + `definition_sha256`; `constraint` (pathless non-code) requires `github_repo_id = NULL, head_sha = NULL`; `contender` requires `(github_repo_id, head_sha)` matching `contenders[].github_repo_id`; `decision` accepts optional `(github_repo_id, head_sha)`; `outcome` is audit/M2-only. `worker` always stamps `agent_harness`; `owner` defaults to `real_surface_verdict` (may downgrade); `delegated_closer` stamps `real_surface_verdict` inside `closer_scope` (else `403`). `real_surface_verdict` requires `kind ∈ target_surface.accepted_kinds`; `agent_harness` accepts any non-empty `kind`.

### `/im` Slash-Command Authorization & Mapping
| Command | Allowed Roles | API Mapping & Anti-Loop Rules |
| :--- | :--- | :--- |
| `/im verdict <id> <pass\|fail\|tweak> ...` | `owner`, `delegated_closer` (in scope) | Maps to `record_evidence` (constraint: `tweak` → `result='partial'`) or `select_winner` (decision). Requires `sha:<7-40hex>` matching current PR or `merge_group` `head_sha` (unambiguous prefix) for code targets; optional for pathless non-code constraints. Synthesizes `evidence.uri` = PR comment URL. Default `kind` auto-selected iff `surface.accepted_kinds.length == 1` (else `422`). |
| `/im except <duration> ...` | `owner` only | Maps to `grant_exception` (`paths` or `outcome`, standing scope-budget exception only; `paths:''` = repo-wide on commented PR's repo). |
| `/im promote sha:<7-40hex> ...` | `owner` only | Maps to `promote_pr` (creates `pr_override` exception bound to PR + changed-files fingerprint, 24h TTL; only path allowing `allow_protected_deletions` or `waive_proof`). |
| `/im unfreeze principal:<id> '<reason>'` | `owner` only | Maps to `unfreeze_principal`. Clears `principals.frozen_at`, sets `unfrozen_at = now()`, and marks that principal's open PRs `needs_eval = true`. |

```bash
# Authenticated GitHub PR comment slash-commands (webhook 'created' only, ignores App's own comments, X-Hub-Signature-256 verified)
# Duration: <int>h or <int>d (capped by max_exception_ttl_hours). Single-quoted '<note|reason>' required at end.
# Errors (401/403/422/SHA mismatch) post a brief PR comment reply WITHOUT echoing '/im' (prevents bot loops).
/im verdict <constraint_id|decision_id> <pass|fail|tweak> [sha:<7-40hex>] [winner:<decision_id:opt-N>] [kind:<kind>] '<note>'
/im except <duration> <paths:<p1,p2>|outcome:<id>> '<reason>'          # standing scope-budget exception only (paths:'' = repo-wide)
/im promote sha:<7-40hex> [allow_protected_deletions] [waive_proof] '<reason>'  # PR-pinned override bound to changed-files fingerprint (24h TTL)
/im unfreeze principal:<id> '<reason>'                                 # clears principals.frozen_at & sets unfrozen_at = now()
```

---

## 4. Two-Axis PR Scope Gate & `path_tree_sha` Proof

The PR Scope Gate is driven strictly by `project_repos.enforcement_status` (`notify_only`, `enforced`, or `unprotected`), reading only `status = 'active'` Outcomes and HardConstraints from the current `intent_versions` row. It evaluates two independent axes — `scope_status ∈ {ok, spill, fault}` and `proof_status ∈ {verified, pending}` — rendered in one Check Run (`IntentMeans / Scope Gate`).

### 4.1 Single `path_tree_sha()` Primitive & Proof Predicate
- **Unified `path_tree_sha(github_repo_id, head_sha, prefixes[])`:** (1) filter `prefixes` to `github_repo_id` and sort lexicographically; (2) for each prefix, strip any trailing `/` (repo root `''` queries `commit.tree.oid`, all other paths query GitHub GraphQL `object(expression: "<head_sha>:<normalized>") { oid __typename }`, failing closed on GraphQL syntax/API errors); (3) hash `SHA-256` over UTF-8 lines `<prefix>\0<typename>:<oid>\n` (lowercase hex `oid`) or `<prefix>\0MISSING\n` if null. `record_evidence` rejects with `422` if every watched path resolves to `MISSING`. (Git LFS hashes pointer blob; submodules hash gitlink OID; multi-repo constraints are satisfied per `github_repo_id`.)
- **Exact RFC 8785 `definition_sha256` (server-computed; `status` excluded so re-activation preserves history):** Outcomes hash `{id, observable, proof, watch_paths (sorted), surface}`; HardConstraints hash `{id, invariant, watch_paths (sorted), surface, blocks_merge}`.
- **Zero-`agent_harness` gating predicate (excluding `result = 'info'`):** Only active `HardConstraint`s with `surface != null` can set `proof_status = 'pending'` (`surface == null` is strictly capsule-advisory). For code constraints (`watch_paths` non-empty; `blocks_merge` ignored), filter `evidence` to `(project_id, target_type='constraint', target_id=C.id, definition_sha256=current(C), github_repo_id=PR.github_repo_id, watch_tree_sha=path_tree_sha(PR), tier='real_surface_verdict', kind ∈ surface.accepted_kinds, result != 'info')` and take latest by `seq DESC`: satisfied iff `result = 'pass'`. Before selecting the latest verdict, apply `requires_review_surface` only to passes so that a newer `fail` or `partial` always counts even on a different or unspecified surface. For pathless non-code constraints (`watch_paths` empty), gates project-wide iff `blocks_merge = true` (requires `surface != null`) using the same `real_surface_verdict` filter with `github_repo_id IS NULL AND head_sha IS NULL`.
- **Non-bypassable Decision gating & `certified_tree_sha`:** Gate matches active/certified Decisions on the PR's `outcome_id` and overlapping paths even if `branch_scopes.decision_id` was omitted. `certified_tree_sha` is computed by `path_tree_sha(github_repo_id, head_sha, paths[])` over the union of `watch_paths` of `decision.constraint_ids` (or the winning `branch_scope.paths` when empty). `select_winner` with `result=pass` rejects with `422 ALL_WATCH_PATHS_MISSING` if every one of those paths resolves to `MISSING`, because that hash would match every later commit that also lacks them. The exact prefixes are stored in `verdict.certified_prefixes`, and PR and `merge_group` evaluation both compare against those rather than re-deriving them (older verdicts without the field use the constraint paths, then any open or closed scope of `verdict.winner_id`) — surviving "branches up to date" rebases and `merge_group` commits automatically. If the constraints now watch different paths in that repo than the verdict was certified on, the Decision is pending as `CERTIFIED_PATHS_CHANGED` until it is re-certified or the list is restored; `certified_prefixes_from` (`constraints` or `scope`) records which list to hold them to. A Decision certified with no paths cannot be compared and stays pending as `CERTIFIED_PATHS_MISSING` until it is re-certified with a winning scope or constraint paths. When a Decision has no constraint paths in the evaluated repo, it matches only if at least one contender belongs to that repo, so a Decision scoped to another repo does not gate it.

### 4.2 Two-Axis Evaluation Rules, 2-Primitive Exceptions & `STOP_BUDGET`
| Axis / State | Condition & Precedence | Exception Behavior (no logical-OR merging; runtime `expires_at > now()`) | Check Conclusion when `enforcement_status != notify_only` |
| :--- | :--- | :--- | :--- |
| `scope_status = fault` (worker-caused → freezes) | Exceeds `red_max_files`, deletes `protected_deletions`, `SCOPE_IDENTITY_MISMATCH` on in-repo PRs, missing provenance on non-owner/non-bot PR (after 60s webhook grace), OR offending principal has `frozen_at IS NOT NULL` | ONLY a matching `pr_override` (`/im promote sha:<hex>`) clears `red_max_files` or `protected_deletions` (with `allow_protected_deletions=true`). Standing `paths`/`outcome` exceptions lift `red_max_files` ONLY when `changed_files ⊆ exception_paths`. Frozen principal & identity mismatch are NEVER waived. | `failure` + sets `principals.frozen_at` on authenticated offending non-owner (`last_sender_gh_id` / `pr_author_gh_id`) on non-fork `default_branch` PRs iff `head_pushed_at > unfrozen_at` (else `UNATTRIBUTED_FAULT`). When principals share a `github_user_id`, it resolves to the active owner, else to the PR scope's active holder, else to the only active principal with that ID; otherwise the ID is ambiguous and nobody is frozen (`UNATTRIBUTED_FAULT`). |
| `scope_status = fault` (superseded → NO freeze) | Linked or path-matched Decision is `retired` (skipped when another matched Decision supersedes it, directly or through a `supersedes_id` chain, unless the branch scope is bound to it or the head branch/SHA matches one of its contenders; the replacement then decides) OR certified with `winner_id != contender_id`, OR bound `outcome_id` is inactive | NEVER waived by any exception | `failure` (NO `STOP_BUDGET` freeze) |
| `scope_status = spill` | Fork PR (`head_repo_id != github_repo_id` — after checking deletions/`red_max_files` fault without freeze), spills outside `branch_scopes.paths`, or exceeds `amber_max_files`/`amber_max_path_groups` | Cleared to `ok` by matching `pr_override`, OR (for non-fork PRs) standing `paths`/`outcome` exception where `changed_files ⊆ exception_paths` | `failure` (NO freeze; split PR or stage on feature branch) |
| `scope_status = ok` | Satisfies provenance, actor identity, path scope, budgets, deletions, and Decision winner (or cleared by exception) | Populates `exception_id` on `pr_evaluations` | Passes scope axis |
| `proof_status = pending` | Touches `watch_paths` of unsatisfied active `surface != null` `HardConstraint`, OR unsatisfied pathless `blocks_merge: true` constraint exists, OR (M1+) matched Decision is not `certified` OR certified contender's `path_tree_sha` drifted (`CONTENDER_DRIFTED`) or was certified with no paths (`CERTIFIED_PATHS_MISSING`) or on a different watched list (`CERTIFIED_PATHS_CHANGED`) | NEVER waived by standing `paths`/`outcome` exceptions; ONLY a matching `pr_override` with `waive_proof = true` waives proof (still never waives retired/losing Decisions) | `failure` (NO freeze; surfaces in Tasting Flight when `scope_status = ok`) |
| `proof_status = verified` | All touched/blocking constraints satisfied and any matched Decision is `certified` with matching `contender_id` and `certified_tree_sha` | Passes proof axis | `success` iff `scope_status = ok` |

### 4.3 Target-Branch Matrix & `merge_group`
| Target | `notify_only` | `enforced` / `unprotected` `fault` | `enforced` / `unprotected` `spill` or `pending` | `enforced` / `unprotected` `ok + verified` |
| :--- | :--- | :--- | :--- | :--- |
| `default_branch` | Always `success` (diagnosis in summary) | `failure` (+ `STOP_BUDGET` on worker-caused non-fork fault) | `failure` (no freeze) | `success` |
| Other feature branches | Always `success` | `success` (advisory summary, no freeze) | `success` (advisory) | `success` |
| `merge_group` (GitHub merge queue) | Always `success` | N/A (GitHub enforces `scope_status = ok` before queue entry) | `failure` if proof axis on `merge_group.head_sha` is `pending` (surfaces in Tasting Flight / `/im verdict`). Evaluates every file in `base_sha...head_sha`; if that range is truncated or `base_sha` is unknown, every active merge-blocking constraint watching the repo counts as touched | `success` (queued & stored in `merge_group_evaluations`) |

Reconciliation triggers (all set `needs_eval = true, eval_generation = eval_generation + 1` in Postgres): `pull_request` (`opened`/`synchronize`/`reopened`/`edited`/`closed`), `push` to `default_branch`, `merge_group`, `record_evidence`/`/im verdict`, Decision transitions, exception grant/revoke/cron expiry, `upsert_intent`, `upsert_profile`, `claim_branch_scope`/`release_branch_scope`, `principals.frozen_at` / `unfreeze_principal` / `revoke_principal`, `set_enforcement_status`, and `reevaluate_pr`.

---

## 5. Branch Scopes, Path Rules & Typed Schema

### 5.1 Path Normalization & Durable Branch Scopes
- **Path rules:** Repo-root-relative POSIX strings, case-sensitive, no leading `./`, no `..`, trailing `/` on directory prefixes (single-file prefixes omit trailing `/`; `''` = repo root), qualified by `github_repo_id`. Prefix matching is segment-boundary only. `protected_deletions` and `scope_gate.path_groups` use the glob matcher (`*` single segment, `**` multi-segment, e.g. `packages/**`; unmatched → `_ungrouped`). Renames count as 1 file for budgets and `delete(old) + add(new)` for `protected_deletions`.
- **Durable `branch_scopes` (shipped from M0):** Local working-directory locking belongs to the orchestrator (`.git/` `flock`, zero tracked files). `claim_branch_scope` takes `SELECT ... FOR UPDATE` on `principals`: rejects `409 FROZEN` if `frozen_at IS NOT NULL`, enforces `max_open_scopes_per_principal` (`409 SCOPE_LIMIT_EXCEEDED`), validates `paths` against `outcome_id.watch_paths` filtered by `github_repo_id` (`422 SCOPE_EXCEEDS_OUTCOME`; if Outcome has no `watch_paths` for that repo, worker must declare explicit non-root prefixes or use profile budgets), rejects `contender_id` without `decision_id` on a new scope, and if `decision_id` is set verifies `decision.outcome_id == outcome_id` and that `contender_id` belongs to the Decision.
- **Scope lifecycle & fork isolation:** On an existing open scope, `holder_id`, `outcome_id`, `decision_id`, and `contender_id` are immutable (`409 SCOPE_HELD` for another holder; same holder may update `paths` within bounds via `claim_branch_scope` before a PR opens). Scopes match PRs ONLY when `head_repo_id == github_repo_id` (forks never match, block closure of, or freeze in-repo scopes). `pull_request.closed` sets `closed_at = now()` ONLY when non-fork AND no other open in-repo `pr_evaluations` row exists for `(github_repo_id, head_branch)`; `pull_request.reopened` reopens the closed scope if no new open scope exists. `release_branch_scope({ github_repo_id, branch })` closes an open scope when no open PR exists.

### 5.2 JSONB Field Schemas
| Column | Exact JSONB Shape & Invariants |
| :--- | :--- |
| `projects.profile` | `{ surfaces: [{id, accepted_kinds[], metrics_schema[]}], scope_gate: {path_groups[], amber_max_files, amber_max_path_groups, red_max_files, protected_deletions[], max_exception_ttl_hours, max_open_scopes_per_principal}, provenance_policy: {allowlisted_bots: [{github_user_id, outcome_id, label?}]}, attention_budget: {max_open_real_surface, max_pending_prs_per_surface}, alert_webhook_url? }` — requires `amber_max_files < red_max_files` and positive integers (`422` if invalid). |
| `intent_versions.outcomes` | `[{ id, definition_sha256, observable, proof, watch_paths?: [{github_repo_id, prefix}], surface?: string, status: 'active'\|'achieved'\|'retired', rationale? }]` — immutable IDs; `upsert_intent` rejects `409` if retiring/removing an Outcome referenced by non-`retired` Decisions. |
| `intent_versions.constraints` | `[{ id, definition_sha256, invariant, watch_paths: [{github_repo_id, prefix}], surface: string\|null, blocks_merge: boolean, status: 'active'\|'retired', rationale? }]` — immutable IDs; `upsert_intent` rejects `409` if removing a constraint referenced by non-`retired` Decisions (naming the constraint and Decision IDs); `blocks_merge: true` with empty `watch_paths` requires `surface != null` (`422`). |
| `principals.closer_scope` | `{ constraint_ids: string[], surfaces: string[] }` — assigned only by `owner`. |
| `decisions.budget` | `{ max_rounds: integer >= 1 }` — hard cap on per-contender `agent_harness` evidence rows (required when `contenders.length >= 2`; optional for rulings). |
| `decisions.contenders` | `[{ id: '<decision_id>:opt-N', label, github_repo_id, ref, ref_verified: boolean, launch_handle? }]` — `ref` is a git branch or commit SHA verified via GitHub API on `github_repo_id` at `open` and `finish`. |
| `decisions.verdict` | `{ winner_id?, github_repo_id?, head_sha?, certified_tree_sha?, certified_prefixes?, certified_prefixes_from?, result: 'pass'\|'fail'\|'tweak', rationale, assumptions: string[], tier, actor_id, at }` |
| `decisions.triggers` | `[{ kind: 'on_intent_change'\|'on_contradicting_evidence'\|'on_ttl', target_id?, review_after? }]` (evaluated in M2; `on_dep_bump` in M3). |
| `exceptions.scope_value` | `pr_override` → `{ pr_number, files_fingerprint_sha256 }`; `paths` → `{ paths: string[] }` (`['']` = repo-wide); `outcome` → `{ outcome_id }`. |

### 5.3 Typed Postgres Schema (14 Tables)
```sql
-- 14 compact Postgres tables (Neon prod; PGLite local dev/CI only). Composite (project_id, id) PKs enforce tenant isolation.
CREATE TABLE projects (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  intent_version      INTEGER NOT NULL DEFAULT 0,   -- atomic CAS counter
  profile             JSONB NOT NULL,               -- validated Domain Profile
  related_project_ids JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE project_repos (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id),
  github_repo_id     BIGINT NOT NULL,
  installation_id    BIGINT NOT NULL,
  repo_full_name     TEXT NOT NULL,            -- derived from GitHub API; refreshed on repository.renamed/transferred
  default_branch     TEXT NOT NULL,            -- derived from GitHub API; refreshed on repository.edited
  enforcement_status TEXT NOT NULL DEFAULT 'notify_only' CHECK (enforcement_status IN ('notify_only','enforced','unprotected')),
  workflow_mode      TEXT NOT NULL DEFAULT 'pr_gated' CHECK (workflow_mode IN ('pr_gated','trunk_direct')),
  archived_at        TIMESTAMPTZ,
  UNIQUE (project_id, github_repo_id)
);
CREATE UNIQUE INDEX project_repos_active_github_id ON project_repos(github_repo_id) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX project_repos_active_full_name ON project_repos(repo_full_name) WHERE archived_at IS NULL;
CREATE TABLE principals (
  project_id     TEXT NOT NULL REFERENCES projects(id),
  id             TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('owner','worker','delegated_closer')),
  github_user_id BIGINT NOT NULL,              -- immutable numeric GitHub user ID
  closer_scope   JSONB,                        -- delegated_closer only: {constraint_ids[], surfaces[]}
  frozen_at      TIMESTAMPTZ,                  -- durable STOP_BUDGET freeze; cleared ONLY by owner /im unfreeze
  unfrozen_at    TIMESTAMPTZ,                  -- prevents self-re-freeze on same head_sha after unfreeze
  freeze_reason  TEXT,
  revoked_at     TIMESTAMPTZ,
  PRIMARY KEY (project_id, id)
);
CREATE UNIQUE INDEX principals_active_closer_gh ON principals(project_id, github_user_id) WHERE role IN ('owner','delegated_closer') AND revoked_at IS NULL;
CREATE TABLE tokens (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  principal_id TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  expires_at   TIMESTAMPTZ NOT NULL,           -- default +90d
  revoked_at   TIMESTAMPTZ,
  FOREIGN KEY (project_id, principal_id) REFERENCES principals(project_id, id)
);
CREATE TABLE intent_versions (
  project_id  TEXT NOT NULL REFERENCES projects(id),
  version     INTEGER NOT NULL,
  purpose     TEXT NOT NULL,
  end_state   TEXT NOT NULL,
  outcomes    JSONB NOT NULL,                  -- immutable IDs; server-computed RFC 8785 definition_sha256
  constraints JSONB NOT NULL,                  -- immutable IDs; server-computed RFC 8785 definition_sha256
  forbidden   JSONB NOT NULL,                  -- string[], max 7 (capsule-advisory)
  unlocked    JSONB NOT NULL,                  -- string[], max 10 (capsule-advisory)
  actor_id    TEXT NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, version),
  FOREIGN KEY (project_id, actor_id) REFERENCES principals(project_id, id)
);
CREATE TABLE decisions (
  project_id               TEXT NOT NULL REFERENCES projects(id),
  id                       TEXT NOT NULL,
  outcome_id               TEXT NOT NULL,
  surface                  TEXT NOT NULL,      -- must exist in projects.profile.surfaces[]
  constraint_ids           JSONB NOT NULL DEFAULT '[]', -- owner-assigned or auto-derived from active constraints on surface
  status                   TEXT NOT NULL CHECK (status IN ('open','awaiting_real_surface','certified','revisit_flagged','retired')),
  question                 TEXT NOT NULL,
  budget                   JSONB,              -- {max_rounds: int >= 1} hard per-contender evidence cap (required for 2+ contenders)
  contenders               JSONB NOT NULL DEFAULT '[]', -- [{id:'<id>:opt-N', label, github_repo_id, ref, ref_verified, launch_handle?}]
  provisional_contender_id TEXT,               -- badge only while awaiting_real_surface; never waives proof
  verdict                  JSONB,              -- {winner_id?, github_repo_id?, head_sha?, certified_tree_sha?, certified_prefixes?, certified_prefixes_from?, result, rationale, assumptions[], tier, actor_id, at}
  triggers                 JSONB NOT NULL DEFAULT '[]',
  supersedes_id            TEXT,
  external_ref             TEXT,               -- optional informational correlation tag (never provenance)
  version                  INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, supersedes_id) REFERENCES decisions(project_id, id)
);
CREATE TABLE exceptions (
  project_id                TEXT NOT NULL REFERENCES projects(id),
  id                        TEXT NOT NULL,
  github_repo_id            BIGINT,
  owner_id                  TEXT NOT NULL,
  scope_type                TEXT NOT NULL CHECK (scope_type IN ('pr_override','paths','outcome')),
  scope_value               JSONB NOT NULL,    -- pr_override:{pr_number, files_fingerprint_sha256}; paths:{paths[]}; outcome:{outcome_id}
  allow_protected_deletions BOOLEAN NOT NULL DEFAULT false, -- allowed ONLY when scope_type = 'pr_override'
  waive_proof               BOOLEAN NOT NULL DEFAULT false, -- allowed ONLY when scope_type = 'pr_override'
  reason                    TEXT NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at                TIMESTAMPTZ NOT NULL,
  revoked_at                TIMESTAMPTZ,
  PRIMARY KEY (project_id, id),
  CHECK (scope_type = 'pr_override' OR (allow_protected_deletions = false AND waive_proof = false)),
  FOREIGN KEY (project_id, owner_id) REFERENCES principals(project_id, id),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id)
);
CREATE TABLE branch_scopes (
  project_id     TEXT NOT NULL REFERENCES projects(id),
  id             TEXT NOT NULL,
  github_repo_id BIGINT NOT NULL,
  branch         TEXT NOT NULL,
  holder_id      TEXT NOT NULL,
  outcome_id     TEXT NOT NULL,                -- active Outcome provenance (standing exceptions widen budgets, not provenance)
  decision_id    TEXT,
  contender_id   TEXT,                         -- '<decision_id>:opt-N' (required when decision_id set)
  external_ref   TEXT,                         -- optional informational correlation tag (never provenance)
  paths          JSONB NOT NULL,               -- normalized prefixes; subset of Outcome watch_paths for github_repo_id
  closed_at      TIMESTAMPTZ,                  -- closed on non-fork PR close (no other open in-repo PR on branch), delete branch, or release
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id),
  FOREIGN KEY (project_id, holder_id) REFERENCES principals(project_id, id),
  FOREIGN KEY (project_id, decision_id) REFERENCES decisions(project_id, id)
);
CREATE UNIQUE INDEX branch_scopes_open_uniq ON branch_scopes(project_id, github_repo_id, branch) WHERE closed_at IS NULL;
CREATE TABLE evidence (
  seq               BIGSERIAL UNIQUE NOT NULL, -- monotonic recency ordering
  project_id        TEXT NOT NULL REFERENCES projects(id),
  id                TEXT NOT NULL,
  definition_sha256 TEXT,                      -- server-stamped RFC 8785 hash of target constraint/outcome
  github_repo_id    BIGINT,                    -- NULL only for pathless non-code evidence
  head_sha          TEXT,                      -- NULL only for pathless non-code evidence
  watch_tree_sha    TEXT,                      -- path_tree_sha(github_repo_id, head_sha, watch_paths)
  target_type       TEXT NOT NULL CHECK (target_type IN ('outcome','constraint','decision','contender')),
  target_id         TEXT NOT NULL,             -- '<decision_id>:opt-N' for contenders
  tier              TEXT NOT NULL CHECK (tier IN ('agent_harness','real_surface_verdict')),
  environment_tier  TEXT CHECK (environment_tier IN ('offline_ci','local_gpu','headset_live')),
  kind              TEXT NOT NULL,
  uri               TEXT NOT NULL,
  content_sha256    TEXT,                      -- optional artifact digest of external URI
  metrics           JSONB NOT NULL DEFAULT '{}',
  result            TEXT NOT NULL CHECK (result IN ('pass','fail','partial','info')),
  actor_id          TEXT NOT NULL,
  at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id),
  FOREIGN KEY (project_id, actor_id) REFERENCES principals(project_id, id)
);
CREATE INDEX evidence_constraint_lookup ON evidence(project_id, target_type, target_id, definition_sha256, github_repo_id, watch_tree_sha, tier, seq DESC);
CREATE TABLE pr_evaluations (
  github_repo_id      BIGINT NOT NULL,
  pr_number           INTEGER NOT NULL,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  head_repo_id        BIGINT NOT NULL,         -- distinguishes in-repo vs fork PRs
  head_sha            TEXT NOT NULL,
  head_pushed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  head_branch         TEXT NOT NULL,
  base_branch         TEXT NOT NULL,
  pr_author_gh_id     BIGINT NOT NULL,         -- pull_request.user.id
  last_sender_gh_id   BIGINT NOT NULL,         -- webhook sender.id on last push/sync
  pr_state            TEXT NOT NULL CHECK (pr_state IN ('open','closed','merged')),
  scope_status        TEXT CHECK (scope_status IN ('ok','spill','fault')),       -- NULL until first eval
  proof_status        TEXT CHECK (proof_status IN ('verified','pending')),       -- NULL until first eval
  exception_id        TEXT,
  outcome_id          TEXT,
  check_run_id        BIGINT,                  -- updated in place post-CAS
  touched_constraints JSONB NOT NULL DEFAULT '[]',
  needs_eval          BOOLEAN NOT NULL DEFAULT true,
  eval_generation     BIGINT NOT NULL DEFAULT 1,
  lease_owner         TEXT,
  leased_until        TIMESTAMPTZ,
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_run_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error          TEXT,
  details             JSONB NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  evaluated_at        TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, pr_number),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id),
  FOREIGN KEY (project_id, exception_id) REFERENCES exceptions(project_id, id)
);
CREATE INDEX pr_evaluations_queue ON pr_evaluations(needs_eval, next_run_at, leased_until) WHERE pr_state = 'open' AND needs_eval = true;
CREATE INDEX pr_evaluations_touched_gin ON pr_evaluations USING GIN (touched_constraints);
CREATE TABLE merge_group_evaluations (
  github_repo_id      BIGINT NOT NULL,
  head_sha            TEXT NOT NULL,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  base_branch         TEXT NOT NULL,
  base_sha            TEXT,                     -- NULL = unknown range, gate fails closed
  proof_status        TEXT CHECK (proof_status IN ('verified','pending')),
  check_run_id        BIGINT,
  touched_constraints JSONB NOT NULL DEFAULT '[]',
  needs_eval          BOOLEAN NOT NULL DEFAULT true,
  eval_generation     BIGINT NOT NULL DEFAULT 1,
  lease_owner         TEXT,
  leased_until        TIMESTAMPTZ,
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_run_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  details             JSONB NOT NULL DEFAULT '{}',
  evaluated_at        TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, head_sha),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id)
);
CREATE TABLE webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,                -- X-GitHub-Delivery atomic dedupe; 7-day cron retention
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE unregistered_deliveries (
  delivery_id     TEXT PRIMARY KEY,
  github_repo_id  BIGINT,
  installation_id BIGINT,
  event_type      TEXT NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE events (
  id           BIGSERIAL PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  kind         TEXT NOT NULL,                  -- pr_evaluated|merge_group_evaluated|scope_claimed|scope_released|principal_frozen|principal_unfrozen|evidence_recorded|decision_changed|exception_changed|intent_updated|profile_updated|enforcement_changed|workflow_mode_changed|direct_push_fault|trunk_push_evaluated|unattributed_fault|dead_letter|note
  ref_id       TEXT,
  principal_id TEXT,
  payload      JSONB NOT NULL DEFAULT '{}',
  at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX events_project_at ON events(project_id, at DESC);
```

---

## 6. Unified 5-State Decisions & Tasting Flights

| From | Operation | Principal | Guard / Effect | To |
| :--- | :--- | :--- | :--- | :--- |
| (none) | `decision(open)` | `worker`, `owner` | Takes `SELECT ... FOR UPDATE` on `projects`: rejects `409 WIP_CAP_EXCEEDED` if count(`open + awaiting_real_surface`) >= `max_open_real_surface`. Validates `surface ∈ profile.surfaces`, `outcome_id` active; derives `constraint_ids` from active constraints on `surface` (or owner-supplied); server mints `id` & `<id>:opt-1..N` (rulings get `opt-1`); verifies `contenders[].ref` via GitHub API | `open` |
| `open` | `record_evidence` (contender) | `worker`, `owner` | When `budget != null`, `agent_harness` appends lock the Decision row (`FOR NO KEY UPDATE`) and enforce hard cap `count(contender agent_harness evidence) < budget.max_rounds` in the insert transaction (`409 BUDGET_EXCEEDED`); `real_surface_verdict` appends take no lock and use no round | `open` |
| `open` | `decision(finish)` | `worker`, `owner` | Allowed for rulings and cage-matches; re-verifies `contenders[].ref` via GitHub API; increments `version` | `awaiting_real_surface` |
| `awaiting_real_surface` | `decision(mark_provisional)` | `worker`, `owner` | Sets `provisional_contender_id` (adds `UNVERIFIED_REAL_SURFACE` capsule badge only; never waives proof on `default_branch`); increments `version` | `awaiting_real_surface` |
| `awaiting_real_surface` | `select_winner` (pass) | `owner`, `delegated_closer` (in scope) | Requires `head_sha` (validated against winner contender's repo) + `winner_id` (required when the Decision has more than one contender; defaults to `opt-1` for rulings); for closers, requires all `decision.constraint_ids` satisfied at `head_sha`; computes `certified_tree_sha = path_tree_sha(...)`; writes `real_surface_verdict` evidence (`uri` optional, default `decision://<id>/v<ver>`); clears `provisional_contender_id`; increments `version`; enqueues linked PRs | `certified` |
| `awaiting_real_surface` | `select_winner` (tweak) | `owner`, `delegated_closer` (in scope) | Writes `evidence.result = 'partial'`; if `budget != null`, increments `budget.max_rounds += 2`; clears `verdict`; increments `version` | `open` |
| `awaiting_real_surface` | `select_winner` (fail) | `owner`, `delegated_closer` (in scope) | Writes `evidence.result = 'fail'`; increments `version`; linked PRs fault without freeze | `retired` |
| `certified` | `decision(flag_revisit)` or M2 cron `on_ttl` | `owner`, M2 cron | Exempt from WIP cap; increments `version` | `revisit_flagged` |
| `revisit_flagged` | `decision(reopen)` | `owner`, `worker` | Takes `SELECT ... FOR UPDATE` on `projects`: rejects `409 WIP_CAP_EXCEEDED` if count(`open + awaiting_real_surface`) >= `max_open_real_surface`; clears `verdict`; increments `version` | `open` |
| any | `decision(retire)` | `owner` | Retires Decision (`expected_version` CAS); increments `version`; linked PRs fault without freeze | `retired` |

Tasting Flights (`get_tasting_flight(surface?)`) return `awaiting_real_surface` Decisions (including `version`), open `pr_evaluations` with `scope_status = 'ok' AND proof_status = 'pending'` (ordered by `created_at ASC`, capped at `max_pending_prs_per_surface` with `total_pending_prs` returned), and pending `merge_group_evaluations`, grouped by `projects.profile.surfaces[].id`. Each decision carries `contender_cards` in contender order (each with `contender_id`, `label`, `launch_handle`, the `head_sha` of the evidence used, and a 3-line `tradeoff_card` rendering the first three `surface.metrics_schema` keys from that contender's newest evidence by `seq DESC` that has a displayed metric key, or null values when none exists); the top-level `launch_handle` and `tradeoff_card` describe the first contender for existing callers.

---

## 7. API Surface, Control Plane & Capsule ETag

Every operation is exposed 1:1 as an MCP tool (`intentmeans_<name>`) and an HTTP JSON endpoint (`POST /v1/<name>`, `Authorization: Bearer <token>`). Decision mutations (`finish`, `mark_provisional`, `select_winner`, `flag_revisit`, `reopen`, `retire`) require `expected_version` CAS (`409 VERSION_CONFLICT`) and return the updated `decision` (with new `version`).

| Tool (Milestone) | Principal | Request → Response Summary |
| :--- | :--- | :--- |
| `create_project` / `init` (M0) | GitHub OAuth (+ operator) | `{ name, profile }` → `{ project_id, owner_principal_id, token, skill_md }` (binds `owner_github_user_id` from verified OAuth) |
| `upsert_profile` (M0) | `owner` | `{ profile }` → `{ profile }` (validates budgets & surfaces) |
| `register_repo` / `unregister_repo` (M0) | `owner` | `register_repo({ github_repo_id, installation_id, workflow_mode? })` verifies owner OAuth admin + installation, derives name/branch; `workflow_mode` is `pr_gated` (default, preserved on re-register when omitted, reset on re-activation) or `trunk_direct` (requires `notify_only`, refuses `enforced`). On first registration, re-activation and re-registration it lists the open PRs on GitHub and inserts a `pr_evaluations` row with `needs_eval=true` for each PR that has none; nothing is evaluated inline. The listing does not prove who pushed, so `last_sender_gh_id=0` (unknown); a deleted fork is stored as `head_repo_id=0`. Stored rows are kept, except that a closed row is reopened and queued when GitHub lists the PR as open at a strictly later `updated_at`. The response reports `open_prs: { status, listed, queued, message? }`: `loaded`, `incomplete` (30-page / 3,000-PR cap reached) or `not_loaded` (GitHub could not list them; registration still succeeds, call again to retry). `unregister_repo({ github_repo_id })` sets `archived_at` (`409` while open scopes/PRs exist) |
| `set_enforcement_status` (M0/M1) | `owner` | `{ enforcement_status: 'notify_only'\|'enforced', github_repo_id? }` → audits all non-archived project repos before flipping to `enforced`, enqueues open PRs |
| `create_principal` / `revoke_principal` / `issue_token` / `revoke_token` (M0) | `owner` | `{ role, github_user_id, closer_scope? }` → `{ principal_id, token?, expires_at? }` (`revoke_principal` enqueues open PRs) |
| `upsert_intent` (M0) | `owner` | `{ expected_intent_version, purpose, end_state, outcomes[], constraints[], forbidden[], unlocked[] }` → `{ intent_version, definition_hashes }` |
| `get_intent_context` (M0; closer M1+) | `worker`, `owner`, `delegated_closer` | `{ github_repo_id?, repo_full_name?, paths?, outcome_ids?, include_all_matched?, if_none_match? }` → Capsule or `304` / `{ not_modified: true }` |
| `claim_branch_scope` / `release_branch_scope` (M0) | `worker`, `owner` | `claim({ github_repo_id, branch, outcome_id, paths[], decision_id?, contender_id?, external_ref? })`; `release({ github_repo_id, branch })` |
| `record_evidence` (M0; closer M1+) | `worker`, `owner`, `delegated_closer` | `{ target_type, target_id, github_repo_id?, head_sha?, kind, uri, content_sha256?, metrics?, result, tier? }` → `{ evidence_id, seq, watch_tree_sha? }` |
| `grant_exception` / `revoke_exception` (M0) | `owner` | `{ github_repo_id?, scope_type: 'paths'\|'outcome', scope_value, ttl_hours, reason }` → `{ exception_id, expires_at }` |
| `reevaluate_pr` (M0) | `owner` | `{ github_repo_id, pr_number }` → `{ eval_generation }` |
| `unfreeze_principal` / `promote_pr` (M1) | `owner` | `unfreeze_principal({ principal_id, reason })`; `promote_pr({ github_repo_id, pr_number, sha, allow_protected_deletions?, waive_proof?, reason })` (creates `pr_override`) |
| `decision` / `get_decision` (M1) | `worker`, `owner` (retire/flag_revisit: `owner`) | `decision({ action, ... })` & `get_decision({ decision_id })` → `{ decision }` (always includes `version`) |
| `select_winner` (M1) | `owner`, `delegated_closer` | `{ decision_id, expected_version, result: 'pass'\|'tweak'\|'fail', winner_id?, head_sha?, kind?, uri?, rationale, assumptions[] }` → `{ decision, evidence_id }` |
| `get_tasting_flight` (M1) | `owner`, `delegated_closer` | `{ surface? }` → `{ surfaces: [{ id, decisions[], pending_prs[], total_pending_prs, pending_merge_groups[] }] }` |
| `record_note` (M1) | `worker`, `owner` | `{ kind: 'blocker'\|'adaptation', ref_id?, message }` → `{ event_id }` |
| `check_alignment` (M2) | `worker`, `owner`, `delegated_closer` | `{ window_days?: 7 }` → `{ status, metrics }` over `events(kind='pr_evaluated')` + `evidence` |

### Capsule Contract (`get_intent_context`)
```yaml
# get_intent_context (MCP: intentmeans_get_intent_context | HTTP: POST /v1/context, Authorization: Bearer <token>)
# Request: { github_repo_id?, repo_full_name?, paths?, outcome_ids?, include_rationale?, include_all_matched?, if_none_match? }
# HTTP accepts If-None-Match -> 304; MCP returns { not_modified: true, etag }. ETag = SHA-256(RFC 8785({ request_params, capsule })).

Response (M0 fields — active items only, deterministic caps & sort):
  { etag: 'sha256:...', intent_version: 7, truncated: false, total_constraints: 4,
    purpose:       '...',
    end_state:     '...',
    outcomes:      [{id, definition_sha256, observable, proof, watch_paths?}], // path-matched first, then watch_paths-empty, id ASC, max 5
    constraints:   [{id, definition_sha256, invariant, watch_paths, surface, blocks_merge}], // path-matched first, id ASC, max 15 (all matched if include_all_matched)
    forbidden:     ['...'],                                                    // max 7, advisory
    unlocked:      ['...'],                                                    // max 10, advisory
    exceptions:    [{id, github_repo_id, scope_type, scope_value, expires_at}], // expires_at ASC, max 10
    branch_scopes: [{github_repo_id, branch, holder_id, outcome_id, paths}] }   // open only, path-overlapping first then branch ASC, max 15

Additional field returned from M1+:
  { decisions: [{id, version, status, surface, provisional_contender_id, badge?, question}] } // non-retired; awaiting_real_surface > revisit_flagged > open > certified, id ASC, max 10
```

### Global HTTP / MCP Error Contract
| Status | Codes & Meaning |
| :--- | :--- |
| `401` | `UNAUTHORIZED` — missing, invalid, expired, or revoked token; revoked principal; invalid GitHub webhook signature. |
| `403` | `FORBIDDEN_ROLE`, `FORBIDDEN_PROJECT`, `FORBIDDEN_SCOPE`, `GITHUB_ADMIN_REQUIRED`. |
| `404` | `NOT_FOUND` — unknown project, repo, decision, outcome, or scope. |
| `409` | `VERSION_CONFLICT`, `SCOPE_HELD`, `SCOPE_LIMIT_EXCEEDED`, `FROZEN`, `WIP_CAP_EXCEEDED`, `BUDGET_EXCEEDED`, `REPO_ALREADY_REGISTERED`, `OPEN_SCOPES_EXIST`, `AUDIT_FAILED`. |
| `422` | `VALIDATION_ERROR`, `SCOPE_EXCEEDS_OUTCOME`, `SHA_MISMATCH`, `ALL_WATCH_PATHS_MISSING`. |

---

## 8. Domain Profiles & OpenClinXR Walkthrough

```yaml
# Example Domain Profile: OpenClinXR (stored in projects.profile JSONB via upsert_profile)
# init template defaults: path_groups:['**'], amber_max_files:20, amber_max_path_groups:2, red_max_files:50,
#   max_exception_ttl_hours:168, max_open_scopes_per_principal:5, max_open_real_surface:5, max_pending_prs_per_surface:10.
project: OpenClinXR  (Step 2 CS-style XR clinical-skills exam on Meta Quest 3)
repos:   [simnova/OpenClinXR (default_branch: main), simnova/opencloudxr (default_branch: main)]
surfaces:
  - { id: 'quest3_worn',     accepted_kinds: ['quest3_worn_run'], metrics_schema: ['fps_p99', 'hair_score', 'latency_ms'] }
  - { id: 'clinical_review', accepted_kinds: ['clinical_signoff', 'psychometric_review'], metrics_schema: ['rubric_score'] }
  - { id: 'owner_review',    accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }
scope_gate:
  path_groups: ['packages/**', 'apps/**', 'tools/**']
  amber_max_files: 20, amber_max_path_groups: 2, red_max_files: 50
  protected_deletions: ['packages/*/src/index.ts', 'tools/*/run-case.ts']
  max_exception_ttl_hours: 168
  max_open_scopes_per_principal: 5
provenance_policy:
  allowlisted_bots: [{ github_user_id: 49699333, outcome_id: 'O-MAINT', label: 'dependabot[bot]' }]
attention_budget:
  max_open_real_surface: 5
  max_pending_prs_per_surface: 10
alert_webhook_url: 'https://hooks.example.com/intentmeans-owner-alerts'  # optional; events table always records alerts
```

| Scenario | How IntentMeans Handles It |
| :--- | :--- |
| Hair realism cage-match | Worker opens Decision `D-4` (`surface: 'quest3_worn'`, `max_rounds: 6`) serving `O-2`; server mints `D-4:opt-1`, `D-4:opt-2`. Workers append up to 6 `agent_harness` rows per contender and call `decision(finish)`. Owner runs Tasting Flight, certifies `D-4:opt-2` pinned via `path_tree_sha`; any PR on `D-4:opt-1` (even if `decision_id` was omitted) faults without freezing, and modifying watched files on `D-4:opt-2` flips proof to `pending` (`CONTENDER_DRIFTED`). |
| Overnight wide refactor | Worker pushes a 248-file sweep without a valid scope. In `notify_only` the Check Run posts `success` with `fault` diagnosis; in `enforced` it posts `failure` and sets `principals.frozen_at` on the authenticated pushing worker until owner runs `/im unfreeze principal:<id>` (setting `unfrozen_at` so the worker does not self-re-freeze). |
| Owner streaming pivot | Owner comments `/im except 48h paths:'' 'streaming prototype'` on `opencloudxr`. Standing scope budgets widen to `scope_status = ok`, while any `quest3_worn` HardConstraints still require real-surface proof unless owner uses `/im promote sha:<hex> waive_proof` on a specific PR. |
| Clinical sign-off | A clinical reviewer with a `delegated_closer` token (`closer_scope: { surfaces: ['clinical_review'], constraint_ids: ['C-CLIN-1'] }`) opens `get_tasting_flight('clinical_review')` and submits `real_surface_verdict` for `C-CLIN-1` (`blocks_merge: true`), enqueueing open PRs to reconcile to `proof_status = verified`. |

---

## 9. Implementation Roadmap (M0–M3)

| Stage | Ships | Infrastructure | Exit Criteria |
| :--- | :--- | :--- | :--- |
| `M0` | 14-table Postgres schema (composite PKs/FKs), GitHub OAuth `create_project`/`intentmeans init` + `intentmeans.skill.md`, OAuth-verified `register_repo`/`unregister_repo`, `set_enforcement_status`, control plane, `upsert_intent` (RFC 8785 hashes), `ETag` `get_intent_context`, `claim_branch_scope`/`release_branch_scope`, `path_tree_sha` `record_evidence`, standing `grant_exception`, leased `pr_evaluations` queue + post-CAS Check Run in `notify_only` mode | Vercel + Neon Postgres (PGLite local dev/CI only), GitHub App webhook + 1–5 min Vercel cron | ≥20 PRs or 7 days evaluated on a real repo, false-fault/pending rates within owner threshold, `set_enforcement_status('enforced')` audit passes on all project repos |
| `M1` | PR Scope Gate flipped to `enforced` on `default_branch` (app_id-pinned `IntentMeans / Scope Gate`, no admin bypass), durable principal `STOP_BUDGET` (`unfrozen_at`) + `/im unfreeze`, PR-pinned `pr_override` (`/im promote sha:...`), durable `merge_group_evaluations`, 5-state `Decision` + non-bypassable matching + `certified_tree_sha` via `path_tree_sha` (WIP cap 5 at `open`), `get_tasting_flight` + GitHub OAuth UI, `delegated_closer`, `/im` slash-commands | GitHub OAuth Tasting Flight web view + PR comment webhook | Parallel workers coordinate via bound branch scopes, PR overrides never land losers, and owner (plus delegated closer if configured) closes a batched Tasting Flight |
| `M2` | `check_alignment` computed drift view (7-day window over `pr_evaluated` events: `aligned` <15% fault+spill, `drifting` 15–35% or harness_ratio >10:1, `violating` >35% or unresolved worker `fault`), executable revisit predicates (`on_intent_change`, `on_contradicting_evidence`, cron `on_ttl`), optional weekly digest | Cron digest & `on_ttl` job | Harness-spinning loops and stale verdicts surface automatically |
| `M3` | Opt-in anonymized cross-project Decision Playbooks, `delegated_exception` role, webhook-fed `on_dep_bump` lockfile trigger | Playbook catalog table | A second project imports a Decision Playbook cleanly |

---

## 10. Evolution Log & Locked Owner Decisions

| Decision | Locked Ruling |
| :--- | :--- |
| PR Scope Gate enforcement | Notify-only in M0 (posts `success` check with full `scope_status` + `proof_status` diagnosis without blocking merges, to calibrate noise); required blocking on `default_branch` from M1 (app_id-pinned `IntentMeans / Scope Gate`, no admin bypass). |
| Hosting & database | Hosted from M0 on Vercel + Neon Postgres (reference deployment); PGLite strictly for local dev and CI tests. |
| Real-surface pacing & authority | Decisions ship in M1 with default WIP cap of 5 (gated at `decision(open)`) and `provisional_contender_id` (`UNVERIFIED_REAL_SURFACE` badge); `delegated_closer` ships in M1 scoped strictly to `closer_scope` (cannot mutate Intent, grant exceptions, or enable `waive_proof`). |

Specification history (informational): Evolved from v1 through five zero-history 4-model adversarial review rounds (v1 → v7). v7 applies strictly subtractive and correctness fixes: unified `path_tree_sha()` for both constraints and `certified_tree_sha`, deleted per-commit walking and `agent_harness` gating fallback, deleted the `quarantine/` tier and `source_scope_id`, split exceptions into two non-overlapping primitives (`pr_override` vs. standing `paths`/`outcome`), added durable queue leases + post-CAS check posting, OAuth-authenticated bootstrap/`register_repo`, non-bypassable Decision gating, `principals.unfrozen_at`, `set_enforcement_status`, and `get_decision`. **0 open escalations — locked for M0/M1 implementation.**

---

## 11. M1.1 Addendum — Default-Branch Hardening (OpenCloudXR audit)

M1.1 is a post-M1 hardening pass motivated by a real-world audit of `simnova/open-cloudxr`. It does not change the v7 two-axis Scope Gate, `real_surface_verdict` vs `agent_harness` separation, or the rule that CI/harness results never certify proof.

### 11.1 Hard protected-default-branch prerequisite for `enforced`
`set_enforcement_status({ enforcement_status: 'enforced' })` fails closed with `422 DEFAULT_BRANCH_UNPROTECTED` unless every targeted non-archived repo has its **default branch protected against direct pushes**. Protection is verified through a GitHub adapter that inspects both:

- classic branch protection (`required_pull_request_reviews`, `lock_branch`, or push `restrictions`);
- GitHub Repository Rulesets, including effective `GET /repos/{owner}/{repo}/rules/branches/{branch}` rules and active rulesets targeting the default branch (`pull_request` or `update` rules).

`unknown` (API unavailable or incomplete) is treated as unprotected for the enforced transition. `register_repo`, `get_repo_status`, `set_enforcement_status`, and the Intent Capsule expose `default_branch_protection: { status: protected|unprotected|unknown, checked_at }` so owners can see direct-push bypass risk immediately. PGLite tests inject protected / unprotected / unknown through the GitHub client fake.

The existing M1 branch-protection audit (Scope Gate `app_id` pin, up-to-date branches, no admin bypass, blocked force-pushes/deletions) still runs after this prerequisite and continues to return `409 AUDIT_FAILED` on failure. The live audit also accepts equivalent ruleset configuration when classic protection is absent.

### 11.2 Advisory default-branch CI health (non-gating)
Each `project_repos` row persists advisory default-branch CI health: `status` (`green`|`red`|`unknown`), `last_green_sha`, `last_checked_sha`, `consecutive_red_count`, `failing_checks` (`[{name, url?}]`), and `updated_at`. The webhook receiver ingests completed `check_suite` and `workflow_run` events on the default branch, updates health idempotently, ignores a late result whose commit is older than the last checked commit (unless that commit is the current branch tip), and records a `ci_health_alert` event when `main` flips red or stays red across consecutive commits. Capsule, `get_repo_status`, and MCP/HTTP status responses surface this health.

The first check on a new SHA saves the previous last green SHA and red streak. A passing check can make the current SHA temporarily green. If any check then fails, health restores the previous green SHA and counts this commit once toward the saved streak. A successful rerun clears that check’s failure. When all failures clear, the current SHA becomes green and the streak resets. A red commit triggers `flipped_red` at the start of a streak or `consecutive_red` thereafter, at most once per alert kind, repository, default branch and SHA. If earlier history is unavailable, a failed SHA cannot serve as its own last green.

CI health is **advisory only**. A red default branch never changes `scope_status`, `proof_status`, Check Run conclusion, or merge gating. Merge authority remains the Scope Gate plus native-OID `real_surface_verdict` proof.

### 11.3 Parked M2 backlog from the OpenCloudXR audit
These items are documented here and intentionally not implemented in M1.1:

- **Rejected-experiments ledger in the Capsule:** surface retired / failed Decisions and rejected contenders so workers do not reopen settled dead ends.
- **Structured `worn` / `injected` / `off-head` proof metadata:** record how real-surface evidence was captured (on-head worn session vs injected stimulus vs off-head replay) as structured fields rather than free-text notes.
- **Cross-repo dependency freshness:** detect stale sibling-repo SHAs / lockfile drift across a project's registered repositories and surface that drift as advisory Capsule context.
