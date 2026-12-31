import {
  type DecisionRecord,
  type ImCommand,
  IntentMeansError,
  imErrorReply,
  parseImCommand,
  resolveContenderId,
  shaPrefixMatches,
} from '@intentmeans/kernel';
import type { AuthPrincipal } from './auth.js';
import { selectWinner } from './decisions.js';
import {
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  rowDecision,
  rowProfile,
} from './json.js';
import type { Runtime } from './runtime.js';
import { grantException, promotePr, recordEvidence, unfreezePrincipal } from './tools.js';

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Json;
}

async function principalForGithubUser(
  runtime: Runtime,
  projectId: string,
  githubUserId: number,
): Promise<AuthPrincipal | null> {
  const rows = await runtime.db.query(
    `SELECT p.*, t.id AS token_id
     FROM principals p
     LEFT JOIN tokens t ON t.project_id = p.project_id AND t.principal_id = p.id AND t.revoked_at IS NULL
     WHERE p.project_id = $1 AND p.github_user_id = $2 AND p.revoked_at IS NULL
       AND p.role IN ('owner', 'delegated_closer')
     ORDER BY CASE WHEN p.role = 'owner' THEN 0 ELSE 1 END
     LIMIT 1`,
    [projectId, githubUserId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    projectId,
    principalId: asString(row.id),
    role: asString(row.role) as AuthPrincipal['role'],
    githubUserId,
    frozenAt: null,
    closerScope: row.closer_scope ? asJson<AuthPrincipal['closerScope']>(row.closer_scope) : null,
    tokenId: typeof row.token_id === 'string' ? row.token_id : 'comment',
  };
}

async function reply(
  runtime: Runtime,
  repo: Record<string, unknown>,
  issueNumber: number,
  message: string,
): Promise<void> {
  await runtime.github.createIssueComment(
    asNumber(repo.installation_id),
    asString(repo.repo_full_name),
    issueNumber,
    imErrorReply(message),
  );
}

export async function handleIssueComment(
  runtime: Runtime,
  repo: Record<string, unknown>,
  payload: Json,
): Promise<void> {
  const action = typeof payload.action === 'string' ? payload.action : '';
  if (action !== 'created') {
    return;
  }
  const comment = asRecord(payload.comment);
  const issue = asRecord(payload.issue);
  const sender = asRecord(payload.sender);
  if (!comment || !issue?.pull_request) {
    return;
  }
  const body = typeof comment.body === 'string' ? comment.body.trim() : '';
  if (!body.startsWith('/im ')) {
    return;
  }
  const user = asRecord(comment.user);
  if (user?.type === 'Bot') {
    return;
  }
  const issueNumber = typeof issue.number === 'number' ? issue.number : null;
  const senderId =
    typeof sender?.id === 'number' ? sender.id : typeof user?.id === 'number' ? user.id : null;
  if (issueNumber === null || senderId === null) {
    return;
  }
  const projectId = asString(repo.project_id);
  const githubRepoId = asNumber(repo.github_repo_id);
  const actor = await principalForGithubUser(runtime, projectId, senderId);
  if (!actor) {
    await reply(runtime, repo, issueNumber, 'unauthorized actor');
    return;
  }
  if (actor.role === 'worker') {
    await reply(runtime, repo, issueNumber, 'workers cannot run slash-commands');
    return;
  }

  const projects = await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [projectId]);
  const profile = rowProfile(projects[0]!);
  let command: ImCommand;
  try {
    command = parseImCommand(body, profile.scope_gate.max_exception_ttl_hours);
  } catch (error) {
    await reply(
      runtime,
      repo,
      issueNumber,
      error instanceof Error ? error.message : 'invalid slash-command',
    );
    return;
  }

  const commentUrl =
    typeof comment.html_url === 'string'
      ? comment.html_url
      : `https://github.com/${asString(repo.repo_full_name)}/pull/${issueNumber}`;

  try {
    if (command.type === 'except') {
      if (actor.role !== 'owner') {
        throw new IntentMeansError('FORBIDDEN_ROLE', 'only owners may grant exceptions');
      }
      await grantException(runtime, actor, {
        github_repo_id: githubRepoId,
        scope_type: command.paths ? 'paths' : 'outcome',
        scope_value: command.paths ? { paths: command.paths } : { outcome_id: command.outcomeId },
        ttl_hours: command.ttlHours,
        reason: command.reason,
      });
      return;
    }
    if (command.type === 'promote') {
      if (actor.role !== 'owner') {
        throw new IntentMeansError('FORBIDDEN_ROLE', 'only owners may promote a pull request');
      }
      // The documented command form accepts GitHub's displayed short SHA.
      // Resolve it against the stored PR head so promotePr (and the
      // promote_pr API) still only ever receives a full SHA.
      const promoteRows = await runtime.db.query(
        `SELECT head_sha FROM pr_evaluations
         WHERE project_id = $1 AND github_repo_id = $2 AND pr_number = $3`,
        [projectId, githubRepoId, issueNumber],
      );
      const storedHead = promoteRows[0] ? asString(promoteRows[0].head_sha) : null;
      if (!storedHead) {
        throw new IntentMeansError('NOT_FOUND', 'Unknown pull request evaluation');
      }
      if (!shaPrefixMatches(storedHead, command.sha)) {
        throw new IntentMeansError('SHA_MISMATCH', 'sha does not match current PR head_sha');
      }
      await promotePr(runtime, actor, {
        github_repo_id: githubRepoId,
        pr_number: issueNumber,
        sha: storedHead,
        allow_protected_deletions: command.allowProtectedDeletions,
        waive_proof: command.waiveProof,
        reason: command.reason,
      });
      return;
    }
    if (command.type === 'unfreeze') {
      if (actor.role !== 'owner') {
        throw new IntentMeansError('FORBIDDEN_ROLE', 'only owners may unfreeze a principal');
      }
      await unfreezePrincipal(runtime, actor, {
        principal_id: command.principalId,
        reason: command.reason,
      });
      return;
    }

    const pr = await runtime.db.query(
      `SELECT * FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [githubRepoId, issueNumber],
    );
    const merge = await runtime.db.query(
      `SELECT * FROM merge_group_evaluations WHERE github_repo_id = $1 ORDER BY evaluated_at DESC NULLS LAST LIMIT 1`,
      [githubRepoId],
    );
    const currentSha =
      (pr[0] ? asString(pr[0].head_sha) : null) ?? (merge[0] ? asString(merge[0].head_sha) : null);
    const decisions = await runtime.db.query(
      `SELECT * FROM decisions WHERE project_id = $1 AND id = $2`,
      [projectId, command.targetId],
    );
    if (decisions[0]) {
      const decision = rowDecision(decisions[0]) as DecisionRecord;
      if (!command.sha || !currentSha || !shaPrefixMatches(currentSha, command.sha)) {
        throw new IntentMeansError('SHA_MISMATCH', 'sha must match current pull request head');
      }
      let winnerId = command.winnerId;
      if (decision.contenders.length >= 2) {
        // A cage-match verdict must record only the contender whose code this
        // pull request carries. Resolve it the way the Scope Gate does; a
        // fork PR may still match a contender by head SHA, never by branch
        // name or branch scope.
        const prRow = pr[0] ?? null;
        const headBranch = prRow ? asString(prRow.head_branch) : '';
        const isFork = !prRow || asNumberOrNull(prRow.head_repo_id) !== githubRepoId;
        let scopeContenderId: string | null = null;
        if (!isFork && headBranch) {
          const scopes = await runtime.db.query(
            `SELECT contender_id, decision_id FROM branch_scopes
             WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
            [projectId, githubRepoId, headBranch],
          );
          if (scopes[0] && asStringOrNull(scopes[0].decision_id) === decision.id) {
            scopeContenderId = asStringOrNull(scopes[0].contender_id);
          }
        }
        const resolvedId = resolveContenderId({
          decision,
          githubRepoId,
          headBranch: isFork ? '' : headBranch,
          headSha: currentSha,
          scopeContenderId,
        });
        const resolved =
          resolvedId && decision.contenders.some((contender) => contender.id === resolvedId)
            ? resolvedId
            : null;
        if (command.result === 'pass') {
          if (!resolved) {
            throw new IntentMeansError(
              'VALIDATION_ERROR',
              'winner does not resolve from this pull request; comment on the winning contender pull request',
            );
          }
          if (winnerId && winnerId !== resolved) {
            throw new IntentMeansError(
              'VALIDATION_ERROR',
              `winner ${winnerId} does not match contender ${resolved} for this pull request`,
            );
          }
          winnerId = winnerId ?? resolved;
        } else if (!winnerId) {
          if (!resolved) {
            throw new IntentMeansError(
              'VALIDATION_ERROR',
              `winner does not resolve from this pull request; add winner:<decision_id:opt-N> (for example winner:${decision.id}:opt-1)`,
            );
          }
          winnerId = resolved;
        }
        // An explicit winner: on fail or tweak keeps working as before, even
        // when it names a contender other than the one this PR carries.
      }
      await selectWinner(runtime, actor, {
        decision_id: decision.id,
        expected_version: decision.version,
        result: command.result,
        winner_id: winnerId,
        head_sha: currentSha,
        kind: command.kind,
        uri: commentUrl,
        rationale: command.note,
        assumptions: [],
        review_surface: command.reviewSurface,
        environment_tier: command.environmentTier,
      });
      return;
    }

    const intentRows = await runtime.db.query(
      `SELECT constraints FROM intent_versions WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [projectId],
    );
    const constraints = intentRows[0]
      ? ((typeof intentRows[0].constraints === 'string'
          ? JSON.parse(intentRows[0].constraints)
          : intentRows[0].constraints) as Array<{
          id: string;
          watch_paths: unknown[];
          surface: string | null;
        }>)
      : [];
    const constraint = constraints.find((item) => item.id === command.targetId);
    if (!constraint) {
      throw new IntentMeansError('NOT_FOUND', 'unknown constraint or decision');
    }
    const pathless = !constraint.watch_paths || constraint.watch_paths.length === 0;
    let matchedSha: string | null = null;
    if (!pathless) {
      const requestedSha = command.sha;
      if (!requestedSha) {
        throw new IntentMeansError('SHA_MISMATCH', 'sha must match current pull request head');
      }
      const candidates = new Map<string, string>();
      if (pr[0]) {
        const prHead = asString(pr[0].head_sha);
        candidates.set(prHead.toLowerCase(), prHead);
      }
      const pendingMergeGroups = await runtime.db.query(
        `SELECT head_sha FROM merge_group_evaluations
         WHERE project_id = $1 AND github_repo_id = $2
           AND (proof_status = 'pending' OR proof_status IS NULL)`,
        [projectId, githubRepoId],
      );
      for (const row of pendingMergeGroups) {
        const headSha = asString(row.head_sha);
        const key = headSha.toLowerCase();
        if (!candidates.has(key)) {
          candidates.set(key, headSha);
        }
      }
      const matches = [...candidates.values()].filter((candidate) =>
        shaPrefixMatches(candidate, requestedSha),
      );
      if (matches.length !== 1) {
        throw new IntentMeansError('SHA_MISMATCH', 'sha must match current pull request head');
      }
      matchedSha = matches[0]!;
    }
    let kind = command.kind;
    if (!kind) {
      const surface = profile.surfaces.find((item) => item.id === constraint.surface);
      if (surface && surface.accepted_kinds.length === 1) {
        kind = surface.accepted_kinds[0];
      } else {
        throw new IntentMeansError('VALIDATION_ERROR', 'kind is required');
      }
    }
    await recordEvidence(runtime, actor, {
      target_type: 'constraint',
      target_id: constraint.id,
      github_repo_id: pathless ? null : githubRepoId,
      head_sha: pathless ? null : matchedSha,
      kind,
      uri: commentUrl,
      result: command.result === 'tweak' ? 'partial' : command.result,
      tier: 'real_surface_verdict',
      review_surface: command.reviewSurface,
      environment_tier: command.environmentTier,
      summary: command.note,
    });
  } catch (error) {
    const message =
      error instanceof IntentMeansError
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : 'slash-command failed';
    await reply(runtime, repo, issueNumber, message);
  }
}
