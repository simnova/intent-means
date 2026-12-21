export const INTENTMEANS_SKILL_MD = `# IntentMeans worker skill

IntentMeans anchors parallel development to human-owned Intent. This file contains no secrets.

## Worker tools (MCP)

Call \`POST /api/mcp\` with \`Authorization: Bearer <worker-token>\`.

- \`intentmeans_get_intent_context\` — fetch the Intent Capsule for a repo/path slice.
- \`intentmeans_claim_branch_scope\` — bind a branch to an Outcome and path prefixes.
- \`intentmeans_release_branch_scope\` — release a branch scope when no open PR remains.
- \`intentmeans_record_evidence\` — append \`agent_harness\` evidence. This never satisfies merge-gating HardConstraints.

## Rules

- Stay inside the claimed branch scope paths.
- Do not treat agent harness results as real-surface proof.
- Capsule \`forbidden\` and \`unlocked\` lists are advisory.
- Ask the project owner for Intent changes, exceptions, and enforcement.
`;
