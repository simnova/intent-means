# IntentMeans

Standalone, project-agnostic service that anchors parallel development to human-owned Intent. This repository implements **Milestone 0 (M0)** from the locked [DESIGN.md](./DESIGN.md) specification.

M0 ships the 14-table Postgres schema, GitHub App webhook receiver, durable `pr_evaluations` queue, notify-only PR Scope Gate, Intent Capsule, branch scopes, `path_tree_sha` evidence, and the M0 MCP/HTTP tool surface. Merge blocking, the 5-state Decision engine, and `delegated_closer` remain M1.

## Workspace layout

```
apps/api                 Next.js HTTP, MCP, webhook, and cron routes (Vercel)
packages/kernel          Paths, RFC 8785 hashes, path_tree_sha, capsule, scope gate
packages/db              Migrations + PGLite / Postgres clients
packages/github          HMAC verification, GitHub App client, test fake
packages/engine          Auth, M0 tools, webhook ingest, leased reconciliation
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
4. Create a GitHub App with webhook URL `https://<deployment>/api/github/webhook` and subscribe to `pull_request`, `push`, `repository`, `delete`, and `merge_group`.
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

M0 `project_repos.enforcement_status` defaults to `notify_only`. The Scope Gate still computes Green / Amber / Red (`ok` / `spill` / `fault`) and proof `verified` / `pending`, and always posts a `success` Check Run with the diagnosis in the summary.
