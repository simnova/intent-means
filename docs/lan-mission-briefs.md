# Mission briefs and the intent hierarchy

Tasks resolve to the most specific recorded intent they serve, and agents get a
compact mission brief (purpose, end state, success criteria, inherited hard
constraints, decision rights) instead of the whole hierarchy.

## Hierarchy

- Project intent nodes `intent:<modelProjectId>` and outcome nodes (for example
  `OUT-XR-01`) are derived on read from the approved intent version. Outcome
  nodes sit under their `parentOutcomeId` outcome, or under the project intent.
  openclinxr and opencloudxr share `intent:prj_openclinxr`.
- Stored nodes live in `<data-dir>/intent-hierarchy.json`, separate from approved
  intent versions. Writes through the API are stored as `proposed`; approved
  intent content is never changed. A stored node with the id of a derived project
  intent node may only set that node's parent (for example a company-level node
  shared by several projects). Cycles are rejected with 409.
- Stored nodes can cite `sources` (docs, decision records, glossary terms,
  commits) so a librarian agent can propose refinements.

## Resolution order

1. Explicit link set with `link` (an automatic default link yields to a more
   specific intent recorded later).
2. `task.intentId`, if it names a known node.
3. The task link `intentLabel`, if it names a known node.
4. The deepest outcome among the task's linked outcomes.
5. The project's project intent node.

Free-form labels such as `INT-OCL-PROGRESSIVE-LOD` do not resolve; the brief
reports them as a legacy label and falls back to the next rule.

## Use

    node scripts/lan-mission-cli.mjs --config <node.json> brief --project <p> --task <id> --text
    node scripts/lan-mission-cli.mjs --config <node.json> audit --project <p> --json
    node scripts/lan-mission-cli.mjs --config <node.json> hierarchy --project <p>
    node scripts/lan-mission-cli.mjs --config <node.json> link --project <p> --task <id> --intent <node-id> [--reason <r>]
    node scripts/lan-mission-cli.mjs --config <node.json> backfill --project <p> [--apply]
    node scripts/lan-mission-cli.mjs --config <node.json> notify-changes --project <p>
    node scripts/lan-mission-cli.mjs --config <node.json> propose-node --id <id> --level company|project|nested --title <t> [--parent <id>] [--projects <a,b>]

`GET /api/lan/projects/:p/tasks/:id/context` includes `missionBrief`, so an agent
launched with only a task reference receives the brief when it reads its task
context. New tasks without a resolvable specific intent get a default link.
`notify-changes` compares each task's intent chain with stored snapshots and
issues a directive only on active (open or claimed) tasks whose chain changed or
whose linked intent was retired. The first run only records snapshots.
