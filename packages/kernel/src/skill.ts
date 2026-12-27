export const INTENTMEANS_SKILL_MD = `# IntentMeans worker skill

IntentMeans anchors parallel development to human-owned Intent. This file contains no secrets.

## Worker tools (MCP)

Call \`POST /api/mcp\` with \`Authorization: Bearer <worker-token>\`.

- \`intentmeans_get_intent_context\` — fetch the Intent Capsule for a repo/path slice, including Bounded Contexts and Ubiquitous Language. Pass \`include_session: true\` once per session for the full shared session block; pass \`context_keys\` to name an exercised Bounded Context that paths do not reveal.
- \`intentmeans_list_bounded_contexts\` — list the project's Bounded Contexts.
- \`intentmeans_list_glossary_terms\` — list the project's Ubiquitous Language glossary.
- \`intentmeans_get_repo_status\` — fetch default-branch protection and advisory CI health.
- \`intentmeans_claim_branch_scope\` — bind a branch to an Outcome and path prefixes. Optional \`advisory_paths\`, \`expires_at\`, \`base_sha\` and \`host\` are coordination-only and shown to peers; they never affect the scope gate.
- \`intentmeans_release_branch_scope\` — release a branch scope when no open PR remains.
- \`intentmeans_record_evidence\` — append \`agent_harness\` evidence. This never satisfies merge-gating HardConstraints.
- \`intentmeans_decision\` — open, finish, mark provisional, or reopen a Decision.
- \`intentmeans_get_decision\` — fetch a Decision, including \`version\`.
- \`intentmeans_record_note\` — record a blocker or adaptation note. Owners only: \`kind: 'means'\` records a provisional operating-means entry delivered in session blocks.
- \`intentmeans_list_evidence\` — list recorded evidence for the project, newest first.
- \`intentmeans_list_notes\` — list blocker, adaptation and operating-means notes, newest first.

## Rules

- Stay inside the claimed branch scope paths.
- Use canonical Ubiquitous Language terms. Do not conflate a term with its forbidden aliases.
- Stay inside the Bounded Context whose watch_paths cover the files you are changing.
- Do not treat agent harness results as real-surface proof. Never call automated CI or agent evidence a sealed verdict.
- Evidence \`environment_tier\` (\`offline_ci\` | \`local_gpu\` | \`headset_live\`) is descriptive only: when omitted it is stored as null and never inferred, and it never satisfies, relaxes or blocks any gate, constraint, role check or \`requires_review_surface\` requirement.
- Capsule \`forbidden\` and \`unlocked\` lists are advisory. Read them with \`total_forbidden\` / \`total_unlocked\`: an empty list with a positive total was trimmed for the token budget, while a zero total means the list is genuinely empty.
- Capsule \`constraint_coverage.matched_paths: 0\` means no constraint watch path is linked to the requested paths; it does not mean the change is unconstrained.
- When a capsule is trimmed, matched-context glossary terms that do not fit as full entries appear in \`glossary_aliases\` (canonical term to its forbidden aliases). Terms in \`ubiquitous_language\` always carry their complete definition; check both fields before using a term.
- Capsule \`repos[].default_branch_ci\` is advisory default-branch CI health and never merge-gating.
- Capsule \`repos[].default_branch_protection\` shows whether the default branch blocks direct pushes. \`repos[].workflow_mode\` is \`pr_gated\` or \`trunk_direct\`; \`degraded\` is true only when an unprotected default branch is unexpected for a \`pr_gated\` repo.
- \`provisional_contender_id\` is a badge only and never waives proof on the default branch.
- On a first query, pass \`include_session: true\`: the \`session\` block carries purpose, end_state, forbidden and unlocked in full plus provisional operating means, and is never trimmed. Later plain queries may carry an etag-only \`session_ref\` when it fits.
- \`related_constraints\` appear only when no constraint matched: labelled \`same_bounded_context\` with \`path_matched: false\`, nearby rules, not matches. They never change totals, coverage or gates.
- \`related_contexts\` lists declared neighbour context keys of matched contexts not covered by your paths.
- \`active_work\` shows peer branch claims overlapping your paths, with the exact shared paths (at most five per peer); \`mine\` marks your own claim and \`stale: true\` marks an expired one. Claim before editing and re-query when paths change.
- Ask the project owner for Intent changes, exceptions, enforcement, and winner selection.
`;
