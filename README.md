# IntentMeans

Standalone, project-agnostic service that anchors parallel development to human-owned Intent. This repository implements **Milestone 1 (M1)** from the locked [DESIGN.md](./DESIGN.md) specification.

M1 ships blocking Scope Gate enforcement on the default branch, `STOP_BUDGET` freezes, PR-pinned overrides, `/im` comment commands, the 5-state Decision engine, `delegated_closer`, Tasting Flights, and durable `merge_group_evaluations`.

M1.1 adds a hard default-branch protection prerequisite before `enforced` mode, plus advisory default-branch CI health tracking. CI health never gates merges.

## Workspace layout

```
apps/api                 Next.js HTTP, MCP, webhook, and cron routes (Vercel)
packages/kernel          Paths, RFC 8785 hashes, path_tree_sha, capsule, scope gate
packages/db              Migrations + PGLite / Postgres clients
packages/github          HMAC verification, GitHub App client, test fake
packages/engine          Auth, M0/M1 tools, webhook ingest, leased reconciliation
DESIGN.md                Locked v7 specification
```

## Quickstart (PGLite, no external database)

```bash
pnpm install
export INTENTMEANS_USE_PGLITE=1
export GITHUB_WEBHOOK_SECRET=dev-webhook-secret
pnpm --filter @intentmeans/api dev
```

- Health: `GET http://localhost:3000/api/health`
- MCP: `POST http://localhost:3000/api/mcp`
- HTTP tools: `POST http://localhost:3000/v1/<tool>` (`POST /v1/context` aliases `get_intent_context`)
- Webhook: `POST http://localhost:3000/api/github/webhook`
- Cron: `GET http://localhost:3000/api/cron/reconcile`

Create a project with a GitHub OAuth token:

```bash
curl -s http://localhost:3000/v1/create_project \
  -H 'content-type: application/json' \
  -d '{"name":"Demo","github_oauth_token":"<github-oauth-token>"}'
```

If `INTENTMEANS_OPERATOR_SECRET` is set, also send `X-Operator-Secret`.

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

## Production: Vercel + Neon Postgres

1. Create a Neon database and set `DATABASE_URL` to the pooled connection string (`sslmode=require`).
2. Deploy this repo to Vercel. `vercel.json` builds `apps/api` and schedules `/api/cron/reconcile` every 2 minutes.
3. Leave `INTENTMEANS_USE_PGLITE` unset in production so the API uses Neon.
4. Create a GitHub App with webhook URL `https://<deployment>/api/github/webhook` and subscribe to `pull_request`, `push`, `repository`, `delete`, `merge_group`, `check_suite`, and `workflow_run`. Grant **Administration: Read** so IntentMeans can inspect classic branch protection and repository rulesets.
5. Install the App on managed repositories, then call `register_repo`.

### Environment variables

| Variable                                    | Purpose                                                                       |
| :------------------------------------------ | :---------------------------------------------------------------------------- |
| `DATABASE_URL`                              | Neon Postgres connection string (production)                                  |
| `INTENTMEANS_USE_PGLITE`                    | Set to `1` for local PGLite                                                   |
| `INTENTMEANS_PGLITE_DATA_DIR`               | Optional on-disk PGLite directory (default in-memory when unset during tests) |
| `GITHUB_APP_ID`                             | GitHub App ID                                                                 |
| `GITHUB_APP_PRIVATE_KEY`                    | GitHub App PEM private key (`\n` escaped)                                     |
| `GITHUB_WEBHOOK_SECRET`                     | HMAC secret for `X-Hub-Signature-256`                                         |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth app credentials for hosted bootstrap                             |
| `INTENTMEANS_OPERATOR_SECRET`               | Optional hosted bootstrap operator secret                                     |
| `CRON_SECRET`                               | Bearer secret for Vercel cron                                                 |

`project_repos.enforcement_status` defaults to `notify_only`. After `set_enforcement_status('enforced')`, default-branch PRs post `failure` for `spill`, `fault`, or `pending` proof. Feature branches stay advisory.

`set_enforcement_status('enforced')` returns `422 DEFAULT_BRANCH_UNPROTECTED` unless the default branch requires pull requests (classic protection or an active ruleset). `get_repo_status` and the Intent Capsule expose `default_branch_protection` and advisory `default_branch_ci`.
