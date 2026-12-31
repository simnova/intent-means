import { verifyGithubSignature } from '@intentmeans/github';
import { IntentMeansError } from '@intentmeans/kernel';
import { handleIssueComment } from './commands.js';
import { enqueueSiblingPrs } from './events.js';
import { asNumber, asString } from './json.js';

import { applyDefaultBranchCiEvent } from './repo-health.js';
import type { Runtime } from './runtime.js';
import { evaluateTrunkPush } from './trunk-push.js';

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
  // GitHub sends head.repo: null after a fork is deleted. An omitted key is
  // not that signal (older fixtures omit it), so only explicit null counts.
  const headRepoExplicitlyNull = head !== null && 'repo' in head && head.repo === null;
  const merged = pull.merged === true;
  const state = pull.state === 'closed' ? (merged ? 'merged' : 'closed') : 'open';
  const githubRepoId = asNumber(repo.github_repo_id);
  const projectId = asString(repo.project_id);
  const headSha = typeof head?.sha === 'string' ? head.sha : '';
  const headBranch = typeof head?.ref === 'string' ? head.ref : '';
  const baseBranch = typeof base?.ref === 'string' ? base.ref : asString(repo.default_branch);
  const authorId = typeof user?.id === 'number' ? user.id : senderId;
  const updatedAt = typeof pull.updated_at === 'string' ? pull.updated_at : null;
  const isPush = action === 'opened' || action === 'synchronize';
  const existing = await runtime.db.query(
    `SELECT head_sha, head_repo_id, pr_state, pr_updated_at FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
    [githubRepoId, prNumber],
  );
  const existingHeadRepoId = existing[0] ? asNumber(existing[0].head_repo_id) : null;
  // A deleted-fork PR (explicit null) must never become an in-repo PR: keep
  // the fork repo id already stored, or use sentinel 0 (never a real repo id)
  // when this PR is first seen with a deleted fork.
  const headRepoId =
    typeof headRepo?.id === 'number'
      ? headRepo.id
      : headRepoExplicitlyNull
        ? (existingHeadRepoId ?? 0)
        : githubRepoId;
  const existingHead = existing[0] ? asString(existing[0].head_sha) : null;
  const headChanged = !existing[0] || existingHead !== headSha;
  if (!headChanged && existing[0] && updatedAt && existing[0].pr_updated_at) {
    if (new Date(asString(existing[0].pr_updated_at)).getTime() > new Date(updatedAt).getTime()) {
      if (isPush) {
        // Late push event on the current head: update only sender and head_pushed_at, then re-queue.
        await runtime.db.query(
          `UPDATE pr_evaluations
             SET last_sender_gh_id = $3,
                 head_pushed_at = now(),
                 needs_eval = true,
                 eval_generation = eval_generation + 1,
                 next_run_at = now()
           WHERE github_repo_id = $1 AND pr_number = $2 AND head_sha = $4`,
          [githubRepoId, prNumber, senderId, headSha],
        );
      }
      return;
    }
  }
  const updateSender = isPush || headChanged;
  const senderToStore = !isPush && headChanged ? 0 : senderId;

  const upserted = await runtime.db.query(
    `INSERT INTO pr_evaluations (
        github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_pushed_at, head_branch, base_branch,
        pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation, next_run_at, pr_updated_at
     ) VALUES ($1,$2,$3,$4,$5,now(),$6,$7,$8,$12,$9,true,1,now(),$10)
     ON CONFLICT (github_repo_id, pr_number) DO UPDATE SET
        project_id = EXCLUDED.project_id,
        head_repo_id = EXCLUDED.head_repo_id,
        head_sha = EXCLUDED.head_sha,
        check_run_id = CASE WHEN pr_evaluations.head_sha <> EXCLUDED.head_sha OR pr_evaluations.base_branch <> EXCLUDED.base_branch OR pr_evaluations.project_id <> EXCLUDED.project_id THEN NULL ELSE pr_evaluations.check_run_id END,
        check_run_head_sha = CASE WHEN pr_evaluations.head_sha <> EXCLUDED.head_sha OR pr_evaluations.base_branch <> EXCLUDED.base_branch OR pr_evaluations.project_id <> EXCLUDED.project_id THEN NULL ELSE pr_evaluations.check_run_head_sha END,
        head_pushed_at = CASE WHEN pr_evaluations.head_sha <> EXCLUDED.head_sha THEN now() ELSE pr_evaluations.head_pushed_at END,
        head_branch = EXCLUDED.head_branch,
        base_branch = EXCLUDED.base_branch,
        pr_author_gh_id = EXCLUDED.pr_author_gh_id,
        last_sender_gh_id = CASE WHEN $11 THEN $12 WHEN pr_evaluations.last_sender_gh_id = 0 AND pr_evaluations.head_sha = EXCLUDED.head_sha AND $13 THEN $12 ELSE pr_evaluations.last_sender_gh_id END,
        pr_state = EXCLUDED.pr_state,
        pr_updated_at = COALESCE(EXCLUDED.pr_updated_at, pr_evaluations.pr_updated_at),
        scope_status = NULL,
        proof_status = NULL,
        exception_id = CASE WHEN pr_evaluations.head_sha <> EXCLUDED.head_sha OR pr_evaluations.base_branch <> EXCLUDED.base_branch OR pr_evaluations.project_id <> EXCLUDED.project_id THEN NULL ELSE pr_evaluations.exception_id END,
        needs_eval = true,
        eval_generation = pr_evaluations.eval_generation + 1,
        next_run_at = now()
      WHERE pr_evaluations.pr_updated_at IS NULL
         OR EXCLUDED.pr_updated_at IS NULL
         OR pr_evaluations.pr_updated_at <= EXCLUDED.pr_updated_at
      RETURNING pr_number`,
    [
      githubRepoId,
      prNumber,
      projectId,
      headRepoId,
      headSha,
      headBranch,
      baseBranch,
      authorId,
      state,
      updatedAt,
      updateSender,
      senderToStore,
      isPush,
    ],
  );

  if (upserted.length === 0) {
    return;
  }

  await enqueueSiblingPrs(
    runtime.db,
    githubRepoId,
    headSha,
    prNumber,
    asString(repo.default_branch),
    existingHead,
  );

  // GitHub also sends labeled, edited and similar events for closed PRs. Only
  // the event that closes this PR may close the branch's scope: a later scope on
  // the same branch belongs to new work. A row still stored as open means the
  // closed event was missed, so any event reporting the PR closed counts.
  const closesPr =
    state !== 'open' &&
    (existing[0] ? asString(existing[0].pr_state) === 'open' : action === 'closed');
  if (closesPr && headRepoId === githubRepoId) {
    const others = await runtime.db.query(
      `SELECT pr_number FROM pr_evaluations
       WHERE github_repo_id = $1 AND head_branch = $2 AND pr_state = 'open' AND head_repo_id = github_repo_id AND pr_number <> $3`,
      [githubRepoId, headBranch, prNumber],
    );
    if (others.length === 0) {
      await runtime.db.query(
        `UPDATE branch_scopes SET closed_at = now(), closed_by_pr = $4
         WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
        [projectId, githubRepoId, headBranch, prNumber],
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
        `UPDATE branch_scopes SET closed_at = NULL, closed_by_pr = NULL
         WHERE id IN (
           SELECT id FROM branch_scopes
           WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3
             AND closed_by_pr = $4
             AND closed_at IS NOT NULL
             AND holder_id IN (
               SELECT id FROM principals
               WHERE project_id = $1 AND revoked_at IS NULL AND frozen_at IS NULL
             )
           ORDER BY closed_at DESC LIMIT 1
         )`,
        [projectId, githubRepoId, headBranch, prNumber],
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
  if (!after || /^0{40}$/.test(after) || /^0{64}$/.test(after)) {
    return;
  }
  // A forced push or an out-of-order commit date can make the tip older than the
  // last checked commit. Remember the tip so that its CI results still count.
  await runtime.db.query(
    `UPDATE project_repos SET default_branch_tip_sha = $2 WHERE id = $1 AND default_branch = $3`,
    [asString(repo.id), after, defaultBranch],
  );
  if (asString(repo.workflow_mode ?? 'pr_gated') === 'trunk_direct') {
    await evaluateTrunkPush(runtime, repo, payload);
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
    // The first parent is the previous branch tip, so its PR says nothing about this commit.
    // Likewise, a parent equal to `payload.before` (the previous branch tip) says nothing:
    // a local `git pull` merge puts the unreviewed local commit first and that tip second.
    // Only the other merged-in parents of a merge commit can associate it with a PR.
    const before = typeof payload.before === 'string' ? payload.before : '';
    for (const parent of parents.slice(1)) {
      if (before && parent === before) {
        continue;
      }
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

  const recordPush = (kind: 'direct_push_fault' | 'direct_push_unverified') =>
    runtime.db.query(
      `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, $2, $3, $4::jsonb)`,
      [
        asString(repo.project_id),
        kind,
        after,
        JSON.stringify({ github_repo_id: githubRepoId, after }),
      ],
    );

  let associated: boolean;
  try {
    associated = await classify();
    if (!associated) {
      const retryMs = runtime.config.directPushRetryMs ?? 10_000;
      if (retryMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
      associated = await classify();
    }
  } catch (error) {
    // Leave a trace of the unclassified push; the delivery still fails.
    await recordPush('direct_push_unverified');
    throw error;
  }
  if (!associated) {
    await recordPush('direct_push_fault');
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
      headCommittedAt: nestedString(suite, ['head_commit', 'timestamp']),
      conclusion: typeof suite?.conclusion === 'string' ? suite.conclusion : null,
      checkName: typeof app?.name === 'string' ? app.name : 'check_suite',
      ...(typeof suite?.url === 'string'
        ? { checkUrl: suite.url }
        : typeof suite?.check_runs_url === 'string'
          ? { checkUrl: suite.check_runs_url }
          : {}),
    });
    return;
  }
  const run = asRecord(payload.workflow_run);
  if (run && Object.hasOwn(run, 'head_repository')) {
    // A PR from a fork's own default branch (e.g. "main") arrives with the
    // base repo as the event target but the fork's head_repository and SHA.
    // Ignore it so fork runs are not recorded as this repo's CI health.
    const headRepo = asRecord(run.head_repository);
    if (!headRepo || headRepo.id !== asNumber(repo.github_repo_id)) {
      return;
    }
  }
  await applyDefaultBranchCiEvent(runtime.db, repo, {
    headBranch: typeof run?.head_branch === 'string' ? run.head_branch : null,
    headSha: typeof run?.head_sha === 'string' ? run.head_sha : null,
    headCommittedAt: nestedString(run, ['head_commit', 'timestamp']),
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
  const oldDefaultBranch = asString(repoRow.default_branch);
  const defaultBranch =
    typeof repository.default_branch === 'string'
      ? repository.default_branch
      : asString(repoRow.default_branch);
  if (event === 'repository') {
    await runtime.db.transaction(async (tx) => {
      if (defaultBranch !== oldDefaultBranch) {
        // The new default branch has no CI/protection evidence yet: reset the
        // old branch's recorded health instead of inheriting it.
        await tx.query(
          `UPDATE project_repos
           SET repo_full_name = $2,
               default_branch = $3,
               ci_health_status = 'unknown',
               ci_last_green_sha = NULL,
               ci_last_checked_sha = NULL,
               ci_last_checked_commit_at = NULL,
               default_branch_tip_sha = NULL,
               ci_health_updated_at = NULL,
               ci_consecutive_red_count = 0,
               ci_prior_green_sha = NULL,
               ci_prior_red_count = NULL,
               ci_failing_checks = '[]'::jsonb,
               default_branch_protection = 'unknown',
               default_branch_protection_checked_at = NULL
           WHERE id = $1`,
          [asString(repoRow.id), fullName, defaultBranch],
        );
      } else {
        await tx.query(
          `UPDATE project_repos SET repo_full_name = $2, default_branch = $3 WHERE id = $1`,
          [asString(repoRow.id), fullName, defaultBranch],
        );
      }
      if (defaultBranch !== oldDefaultBranch) {
        await tx.query(
          `UPDATE pr_evaluations
           SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
           WHERE project_id = $1 AND pr_state = 'open'
             AND base_branch IN ($2, $3)`,
          [asString(repoRow.project_id), oldDefaultBranch, defaultBranch],
        );
      }
    });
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

  const usePendingClaim = eventType === 'push' || eventType === 'issue_comment';
  if (usePendingClaim) {
    const claimed = await runtime.db.query(
      `INSERT INTO webhook_deliveries (delivery_id, status, claimed_at) VALUES ($1, 'pending', now())
       ON CONFLICT (delivery_id) DO UPDATE SET
         status = 'pending',
         claimed_at = now(),
         completed_at = NULL
       WHERE webhook_deliveries.status = 'failed'
          OR (webhook_deliveries.status = 'pending' AND webhook_deliveries.claimed_at < now() - interval '5 minutes')
       RETURNING delivery_id`,
      [deliveryId],
    );
    if (claimed.length === 0) {
      return { status: 202, body: { accepted: true, duplicate: true } };
    }
  } else {
    const existing = await runtime.db.query(
      `SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = $1`,
      [deliveryId],
    );
    if (existing.length > 0) {
      return { status: 202, body: { accepted: true, duplicate: true } };
    }
  }

  const newInstallationId = nestedNumber(payload, ['installation', 'id']);
  const storedInstallationId = asNumber(repo.installation_id);
  if (
    githubRepoId !== null &&
    typeof newInstallationId === 'number' &&
    Number.isSafeInteger(newInstallationId) &&
    newInstallationId > 0 &&
    newInstallationId !== storedInstallationId
  ) {
    let owns = false;
    try {
      owns = await runtime.github.installationOwnsRepo(newInstallationId, githubRepoId);
    } catch {
      owns = false;
    }
    if (owns) {
      await runtime.db.query(
        `UPDATE project_repos
         SET installation_id = $3
         WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
        [asString(repo.project_id), githubRepoId, newInstallationId],
      );
      await runtime.db.query(
        `UPDATE pr_evaluations
         SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
         WHERE project_id = $1 AND github_repo_id = $2 AND pr_state = 'open'`,
        [asString(repo.project_id), githubRepoId],
      );
      // Merge groups have no closed state: wake only unfinished rows, never old settled ones.
      await runtime.db.query(
        `UPDATE merge_group_evaluations
         SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
         WHERE project_id = $1 AND github_repo_id = $2 AND (needs_eval OR publish_pending)`,
        [asString(repo.project_id), githubRepoId],
      );
      repo.installation_id = newInstallationId;
    }
  }

  const senderId = nestedNumber(payload, ['sender', 'id']) ?? 0;
  try {
    if (eventType === 'pull_request') {
      await runtime.db.transaction(async (tx) => {
        await enqueuePullRequest({ ...runtime, db: tx } as Runtime, repo, payload, senderId);
      });
    } else if (eventType === 'push') {
      await handlePush(runtime, repo, payload);
    } else if (eventType === 'repository') {
      await runtime.db.transaction(async (tx) => {
        await handleRepoMetadata({ ...runtime, db: tx } as Runtime, repo, payload, eventType);
      });
    } else if (eventType === 'delete') {
      const refType = nestedString(payload, ['ref_type']);
      const ref = nestedString(payload, ['ref']);
      if (refType === 'branch' && ref) {
        const projectId = asString(repo.project_id);
        const githubRepoId = asNumber(repo.github_repo_id);
        const openPrs = await runtime.db.query(
          `SELECT pr_number FROM pr_evaluations
           WHERE project_id = $1 AND github_repo_id = $2 AND head_branch = $3
             AND pr_state = 'open' AND head_repo_id = github_repo_id`,
          [projectId, githubRepoId, ref],
        );
        const only = openPrs.length === 1 ? openPrs[0] : null;
        const closedByPr = only ? asNumber(only.pr_number) : null;
        await runtime.db.query(
          `UPDATE branch_scopes SET closed_at = now(), closed_by_pr = $4
         WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
          [projectId, githubRepoId, ref, closedByPr],
        );
      }
    } else if (eventType === 'issue_comment') {
      await handleIssueComment(runtime, repo, payload);
    } else if (eventType === 'check_suite' || eventType === 'workflow_run') {
      await handleDefaultBranchCi(runtime, repo, payload, eventType);
    } else if (eventType === 'merge_group') {
      const mergeGroup = asRecord(payload.merge_group);
      const headSha = typeof mergeGroup?.head_sha === 'string' ? mergeGroup.head_sha : null;
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (headSha && action === 'destroyed') {
        await runtime.db.query(
          `DELETE FROM merge_group_evaluations WHERE project_id = $1 AND github_repo_id = $2 AND head_sha = $3`,
          [asString(repo.project_id), asNumber(repo.github_repo_id), headSha],
        );
      } else if (headSha) {
        const baseBranch =
          typeof mergeGroup?.base_ref === 'string'
            ? mergeGroup.base_ref.replace('refs/heads/', '')
            : asString(repo.default_branch);
        const baseSha =
          typeof mergeGroup?.base_sha === 'string' && mergeGroup.base_sha !== ''
            ? mergeGroup.base_sha
            : null;
        await runtime.db.query(
          `INSERT INTO merge_group_evaluations (github_repo_id, head_sha, project_id, base_branch, base_sha, needs_eval, eval_generation, next_run_at)
         VALUES ($1,$2,$3,$4,$5,true,1,now())
         ON CONFLICT (github_repo_id, head_sha) DO UPDATE SET
            project_id = EXCLUDED.project_id,
            base_branch = EXCLUDED.base_branch,
            base_sha = COALESCE(EXCLUDED.base_sha, merge_group_evaluations.base_sha),
           needs_eval = true,
           eval_generation = merge_group_evaluations.eval_generation + 1,
           next_run_at = now()`,
          [asNumber(repo.github_repo_id), headSha, asString(repo.project_id), baseBranch, baseSha],
        );
      }
    }
  } catch (error) {
    if (usePendingClaim) {
      await runtime.db.query(
        `UPDATE webhook_deliveries SET status = 'failed', completed_at = now() WHERE delivery_id = $1`,
        [deliveryId],
      );
    }
    throw error;
  }

  if (usePendingClaim) {
    await runtime.db.query(
      `UPDATE webhook_deliveries SET status = 'completed', completed_at = now() WHERE delivery_id = $1`,
      [deliveryId],
    );
  } else {
    await runtime.db.query(
      `INSERT INTO webhook_deliveries (delivery_id, status, completed_at) VALUES ($1, 'completed', now()) ON CONFLICT (delivery_id) DO NOTHING`,
      [deliveryId],
    );
  }

  return { status: 202, body: { accepted: true } };
}
