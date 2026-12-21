import { verifyGithubSignature } from '@intentmeans/github';
import { IntentMeansError } from '@intentmeans/kernel';
import { handleIssueComment } from './commands';
import { asNumber, asString } from './json';
import { reconcileOnce } from './reconcile';
import { applyDefaultBranchCiEvent } from './repo-health';
import type { Runtime } from './runtime';

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Json;
}

function nestedNumber(root: Json | null, path: string[]): number | null {
  let current: unknown = root;
  for (const key of path) {
    const record = asRecord(current);
    if (!record) {
      return null;
    }
    current = record[key];
  }
  return typeof current === 'number' ? current : null;
}

function nestedString(root: Json | null, path: string[]): string | null {
  let current: unknown = root;
  for (const key of path) {
    const record = asRecord(current);
    if (!record) {
      return null;
    }
    current = record[key];
  }
  return typeof current === 'string' ? current : null;
}

async function lookupRegisteredRepo(runtime: Runtime, githubRepoId: number | null) {
  if (githubRepoId === null) {
    return null;
  }
  const rows = await runtime.db.query(
    `SELECT * FROM project_repos WHERE github_repo_id = $1 AND archived_at IS NULL`,
    [githubRepoId],
  );
  return rows[0] ?? null;
}

async function enqueuePullRequest(
  runtime: Runtime,
  repo: Record<string, unknown>,
  payload: Json,
  senderId: number,
): Promise<void> {
  const pull = asRecord(payload.pull_request);
  if (!pull) {
    return;
  }
  const action = typeof payload.action === 'string' ? payload.action : '';
  const prNumber =
    typeof pull.number === 'number' ? pull.number : nestedNumber(payload, ['number']);
  if (prNumber === null) {
    return;
  }
  const head = asRecord(pull.head);
  const base = asRecord(pull.base);
  const user = asRecord(pull.user);
  const headRepo = asRecord(head?.repo);
  const merged = pull.merged === true;
  const state = pull.state === 'closed' ? (merged ? 'merged' : 'closed') : 'open';
  const githubRepoId = asNumber(repo.github_repo_id);
  const projectId = asString(repo.project_id);
  const headRepoId = typeof headRepo?.id === 'number' ? headRepo.id : githubRepoId;
  const headSha = typeof head?.sha === 'string' ? head.sha : '';
  const headBranch = typeof head?.ref === 'string' ? head.ref : '';
  const baseBranch = typeof base?.ref === 'string' ? base.ref : asString(repo.default_branch);
  const authorId = typeof user?.id === 'number' ? user.id : senderId;

  await runtime.db.query(
    `INSERT INTO pr_evaluations (
        github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_pushed_at, head_branch, base_branch,
        pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation, next_run_at
     ) VALUES ($1,$2,$3,$4,$5,now(),$6,$7,$8,$9,$10,true,1,now())
     ON CONFLICT (github_repo_id, pr_number) DO UPDATE SET
        head_repo_id = EXCLUDED.head_repo_id,
        head_sha = EXCLUDED.head_sha,
        head_pushed_at = CASE WHEN pr_evaluations.head_sha <> EXCLUDED.head_sha THEN now() ELSE pr_evaluations.head_pushed_at END,
        head_branch = EXCLUDED.head_branch,
        base_branch = EXCLUDED.base_branch,
        pr_author_gh_id = EXCLUDED.pr_author_gh_id,
        last_sender_gh_id = EXCLUDED.last_sender_gh_id,
        pr_state = EXCLUDED.pr_state,
        scope_status = NULL,
        proof_status = NULL,
        needs_eval = true,
        eval_generation = pr_evaluations.eval_generation + 1,
        next_run_at = now()`,
    [
      githubRepoId,
      prNumber,
      projectId,
      headRepoId,
      headSha,
      headBranch,
      baseBranch,
      authorId,
      senderId,
      state,
    ],
  );

  if ((action === 'closed' || state !== 'open') && headRepoId === githubRepoId) {
    const others = await runtime.db.query(
      `SELECT pr_number FROM pr_evaluations
       WHERE github_repo_id = $1 AND head_branch = $2 AND pr_state = 'open' AND head_repo_id = github_repo_id AND pr_number <> $3`,
      [githubRepoId, headBranch, prNumber],
    );
    if (others.length === 0) {
      await runtime.db.query(
        `UPDATE branch_scopes SET closed_at = now()
         WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
        [projectId, githubRepoId, headBranch],
      );
    }
  }

  if (action === 'reopened' && headRepoId === githubRepoId) {
    const openScope = await runtime.db.query(
      `SELECT id FROM branch_scopes WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
      [projectId, githubRepoId, headBranch],
    );
    if (openScope.length === 0) {
      await runtime.db.query(
        `UPDATE branch_scopes SET closed_at = NULL
         WHERE project_id = $1 AND id = (
           SELECT id FROM branch_scopes
           WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NOT NULL
           ORDER BY closed_at DESC LIMIT 1
         )`,
        [projectId, githubRepoId, headBranch],
      );
    }
  }
}

async function handlePush(
  runtime: Runtime,
  repo: Record<string, unknown>,
  payload: Json,
): Promise<void> {
  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  const defaultBranch = asString(repo.default_branch);
  if (ref !== `refs/heads/${defaultBranch}`) {
    return;
  }
  const githubRepoId = asNumber(repo.github_repo_id);
  await runtime.db.query(
    `UPDATE pr_evaluations
     SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
     WHERE github_repo_id = $1 AND pr_state = 'open' AND base_branch = $2`,
    [githubRepoId, defaultBranch],
  );
  const after = typeof payload.after === 'string' ? payload.after : '';
  if (!after || after === '0000000000000000000000000000000000000000') {
    return;
  }
  const classify = async (): Promise<boolean> => {
    const associated = await runtime.github.findMergedPullBySha(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      after,
    );
    if (associated) {
      return true;
    }
    const parents = await runtime.github.getCommitParents(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      after,
    );
    for (const parent of parents) {
      if (
        await runtime.github.findMergedPullBySha(
          asNumber(repo.installation_id),
          asString(repo.repo_full_name),
          parent,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  let associated = await classify();
  if (!associated) {
    const retryMs = runtime.config.directPushRetryMs ?? 10_000;
    if (retryMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
    associated = await classify();
  }
  if (!associated) {
    await runtime.db.query(
      `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, 'direct_push_fault', $2, $3::jsonb)`,
      [asString(repo.project_id), after, JSON.stringify({ github_repo_id: githubRepoId, after })],
    );
  }
}

async function handleDefaultBranchCi(
  runtime: Runtime,
  repo: Record<string, unknown>,
  payload: Json,
  eventType: string,
): Promise<void> {
  const action = typeof payload.action === 'string' ? payload.action : '';
  if (action !== 'completed') {
    return;
  }
  if (eventType === 'check_suite') {
    const suite = asRecord(payload.check_suite);
    const app = asRecord(suite?.app);
    await applyDefaultBranchCiEvent(runtime.db, repo, {
      headBranch: typeof suite?.head_branch === 'string' ? suite.head_branch : null,
      headSha: typeof suite?.head_sha === 'string' ? suite.head_sha : null,
      conclusion: typeof suite?.conclusion === 'string' ? suite.conclusion : null,
      checkName:
        typeof app?.name === 'string'
          ? app.name
          : typeof suite?.app === 'object'
            ? 'check_suite'
            : 'check_suite',
      ...(typeof suite?.url === 'string'
        ? { checkUrl: suite.url }
        : typeof suite?.check_runs_url === 'string'
          ? { checkUrl: suite.check_runs_url }
          : {}),
    });
    return;
  }
  const run = asRecord(payload.workflow_run);
  await applyDefaultBranchCiEvent(runtime.db, repo, {
    headBranch: typeof run?.head_branch === 'string' ? run.head_branch : null,
    headSha: typeof run?.head_sha === 'string' ? run.head_sha : null,
    conclusion: typeof run?.conclusion === 'string' ? run.conclusion : null,
    checkName: typeof run?.name === 'string' ? run.name : 'workflow_run',
    ...(typeof run?.html_url === 'string' ? { checkUrl: run.html_url } : {}),
  });
}

async function handleRepoMetadata(
  runtime: Runtime,
  repoRow: Record<string, unknown>,
  payload: Json,
  event: string,
): Promise<void> {
  const repository = asRecord(payload.repository);
  if (!repository) {
    return;
  }
  const fullName =
    typeof repository.full_name === 'string'
      ? repository.full_name
      : asString(repoRow.repo_full_name);
  const defaultBranch =
    typeof repository.default_branch === 'string'
      ? repository.default_branch
      : asString(repoRow.default_branch);
  if (event === 'repository') {
    await runtime.db.query(
      `UPDATE project_repos SET repo_full_name = $2, default_branch = $3 WHERE id = $1`,
      [asString(repoRow.id), fullName, defaultBranch],
    );
  }
}

export async function handleWebhook(
  runtime: Runtime,
  rawBody: string,
  headers: Headers,
): Promise<{ status: number; body: unknown }> {
  const secret = runtime.config.webhookSecret;
  if (!verifyGithubSignature(secret, rawBody, headers.get('x-hub-signature-256'))) {
    throw new IntentMeansError('UNAUTHORIZED', 'Invalid GitHub webhook signature');
  }
  const deliveryId = headers.get('x-github-delivery');
  const eventType = headers.get('x-github-event') ?? 'unknown';
  if (!deliveryId) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Missing X-GitHub-Delivery');
  }
  const payload = JSON.parse(rawBody) as Json;
  const githubRepoId = nestedNumber(payload, ['repository', 'id']);
  const installationId = nestedNumber(payload, ['installation', 'id']);
  const repo = await lookupRegisteredRepo(runtime, githubRepoId);

  if (!repo) {
    await runtime.db.query(
      `INSERT INTO unregistered_deliveries (delivery_id, github_repo_id, installation_id, event_type)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (delivery_id) DO NOTHING`,
      [deliveryId, githubRepoId, installationId, eventType],
    );
    return { status: 202, body: { accepted: true, unregistered: true } };
  }

  const inserted = await runtime.db.transaction(async (tx) => {
    const existing = await tx.query(
      `SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = $1`,
      [deliveryId],
    );
    if (existing.length > 0) {
      return false;
    }
    await tx.query(`INSERT INTO webhook_deliveries (delivery_id) VALUES ($1)`, [deliveryId]);
    return true;
  });
  if (!inserted) {
    return { status: 202, body: { accepted: true, duplicate: true } };
  }

  const senderId = nestedNumber(payload, ['sender', 'id']) ?? 0;
  if (eventType === 'pull_request') {
    await enqueuePullRequest(runtime, repo, payload, senderId);
  } else if (eventType === 'push') {
    await handlePush(runtime, repo, payload);
  } else if (eventType === 'repository') {
    await handleRepoMetadata(runtime, repo, payload, eventType);
  } else if (eventType === 'delete') {
    const refType = nestedString(payload, ['ref_type']);
    const ref = nestedString(payload, ['ref']);
    if (refType === 'branch' && ref) {
      await runtime.db.query(
        `UPDATE branch_scopes SET closed_at = now()
         WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
        [asString(repo.project_id), asNumber(repo.github_repo_id), ref],
      );
    }
  } else if (eventType === 'issue_comment') {
    await handleIssueComment(runtime, repo, payload);
  } else if (eventType === 'check_suite' || eventType === 'workflow_run') {
    await handleDefaultBranchCi(runtime, repo, payload, eventType);
  } else if (eventType === 'merge_group') {
    const mergeGroup = asRecord(payload.merge_group);
    const headSha = typeof mergeGroup?.head_sha === 'string' ? mergeGroup.head_sha : null;
    const baseBranch =
      typeof mergeGroup?.base_ref === 'string'
        ? mergeGroup.base_ref.replace('refs/heads/', '')
        : asString(repo.default_branch);
    if (headSha) {
      await runtime.db.query(
        `INSERT INTO merge_group_evaluations (github_repo_id, head_sha, project_id, base_branch, needs_eval, eval_generation, next_run_at)
         VALUES ($1,$2,$3,$4,true,1,now())
         ON CONFLICT (github_repo_id, head_sha) DO UPDATE SET
           needs_eval = true,
           eval_generation = merge_group_evaluations.eval_generation + 1,
           next_run_at = now()`,
        [asNumber(repo.github_repo_id), headSha, asString(repo.project_id), baseBranch],
      );
    }
  }

  if (runtime.config.autoReconcile !== false) {
    void reconcileOnce(runtime, `webhook-${deliveryId}`).catch(() => undefined);
  }
  return { status: 202, body: { accepted: true } };
}
