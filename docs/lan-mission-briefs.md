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
  intent versions. Writes through propose-node are stored as `proposed`; approved
  intent content is never changed. A stored node with the id of a derived project
  intent node may only set that node's parent (for example a company-level node
  shared by several projects). Cycles are rejected with 409.
- Stored nodes can cite `sources` (docs, decision records, glossary terms,
  commits) so a librarian agent can propose refinements.

## Owner review

On the LAN server, open `/admin/intents` over HTTPS or loopback, enter the project
ID and LAN token, and select **Review**. Only the owner sees **Approve** on
proposed nested nodes. Review the parent, scope and content first. If the proposal
changes, reload and review it again. The page keeps the token in memory only.

With a protected owner config containing the server URL and owner token, the
equivalent command for the first requested review in `openclinxr` is

    node scripts/lan-mission-cli.mjs --config <owner.json> approve-node --id INT-OCL-GOLDEN-PATH

`POST /api/lan/intents/nodes/:id/approve` needs no body. Missing or invalid
credentials return 401 and paired workers receive 403. Unknown nodes return
404. Only stored, proposed nested nodes can transition (otherwise 409).
The UI sends the quoted proposal `updatedAt` in `If-Match` (412 on mismatch).
The server writes `approvedBy` and `approvedAt` from the owner principal and
server clock, together with an entry in the hierarchy's `approvals` array
containing the node ID, previous and new status, approver and timestamp.
Hierarchy reads and mission brief chains show `approved`. Proposals ignore
approval fields and cannot replace approved nodes (409), even for the owner.
Propose revisions under a new ID for separate review.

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
