import {
  anyPathMatches,
  filterRepoPrefixes,
  globMatch,
  pathCoveredByPrefixes,
  pathGroupFor,
  pathMatchesPrefix,
} from './paths';
import type {
  ChangedFile,
  DomainProfile,
  EnforcementStatus,
  HardConstraint,
  Outcome,
  ProofStatus,
  ScopeStatus,
} from './types';

export type ScopeGatePrincipal = {
  id: string;
  role: 'owner' | 'worker' | 'delegated_closer';
  github_user_id: number;
  frozen_at: string | null;
  unfrozen_at: string | null;
  revoked_at: string | null;
};

export type ScopeGateScope = {
  holder_id: string;
  holder_github_user_id: number;
  outcome_id: string;
  paths: string[];
};

export type ScopeGateException = {
  id: string;
  github_repo_id: number | null;
  scope_type: 'pr_override' | 'paths' | 'outcome';
  scope_value: Record<string, unknown>;
  allow_protected_deletions: boolean;
  waive_proof: boolean;
  expires_at: string;
  revoked_at: string | null;
};

export type ScopeGateEvidence = {
  target_type: string;
  target_id: string;
  definition_sha256: string | null;
  github_repo_id: number | null;
  head_sha: string | null;
  watch_tree_sha: string | null;
  tier: string;
  kind: string;
  result: string;
  seq: number;
};

export type ScopeGateInput = {
  enforcementStatus: EnforcementStatus;
  defaultBranch: string;
  baseBranch: string;
  githubRepoId: number;
  headRepoId: number;
  changedFiles: ChangedFile[];
  profile: DomainProfile;
  scope: ScopeGateScope | null;
  principals: ScopeGatePrincipal[];
  prAuthorGhId: number;
  lastSenderGhId: number;
  exceptions: ScopeGateException[];
  outcomes: Outcome[];
  constraints: HardConstraint[];
  evidence: ScopeGateEvidence[];
  watchTreeShaByConstraint: Record<string, string>;
  now: Date;
  headPushedAt: Date;
};

export type ScopeGateResult = {
  scopeStatus: ScopeStatus;
  proofStatus: ProofStatus;
  conclusion: 'success' | 'failure' | 'action_required';
  summary: string;
  diagnosis: string[];
  exceptionId: string | null;
  outcomeId: string | null;
  touchedConstraints: string[];
  freezePrincipalId: string | null;
};

function activeExceptions(
  exceptions: ScopeGateException[],
  now: Date,
  githubRepoId: number,
): ScopeGateException[] {
  return exceptions.filter((exception) => {
    if (exception.revoked_at) {
      return false;
    }
    if (new Date(exception.expires_at).getTime() <= now.getTime()) {
      return false;
    }
    return exception.github_repo_id === null || exception.github_repo_id === githubRepoId;
  });
}

function deletedPaths(files: ChangedFile[]): string[] {
  const deleted: string[] = [];
  for (const file of files) {
    if (file.status === 'removed') {
      deleted.push(file.path);
    }
    if (file.status === 'renamed' && file.previous_path) {
      deleted.push(file.previous_path);
    }
  }
  return deleted;
}

function changedPaths(files: ChangedFile[]): string[] {
  return files.map((file) => file.path);
}

function standingExceptionCovers(
  exception: ScopeGateException,
  changed: string[],
  outcomeId: string | null,
): boolean {
  if (exception.scope_type === 'paths') {
    const paths = Array.isArray(exception.scope_value.paths)
      ? exception.scope_value.paths.filter((entry): entry is string => typeof entry === 'string')
      : [];
    if (paths.includes('')) {
      return true;
    }
    return changed.every((path) => pathCoveredByPrefixes(path, paths));
  }
  if (exception.scope_type === 'outcome') {
    return (
      typeof exception.scope_value.outcome_id === 'string' &&
      exception.scope_value.outcome_id === outcomeId
    );
  }
  return false;
}

function constraintSatisfied(constraint: HardConstraint, input: ScopeGateInput): boolean {
  if (constraint.surface === null) {
    return true;
  }
  const surface = input.profile.surfaces.find((item) => item.id === constraint.surface);
  if (!surface) {
    return false;
  }
  const pathless = constraint.watch_paths.length === 0;
  const matches = input.evidence
    .filter((row) => {
      if (row.target_type !== 'constraint' || row.target_id !== constraint.id) {
        return false;
      }
      if (row.definition_sha256 !== constraint.definition_sha256) {
        return false;
      }
      if (row.tier !== 'real_surface_verdict' || row.result === 'info') {
        return false;
      }
      if (!surface.accepted_kinds.includes(row.kind)) {
        return false;
      }
      if (pathless) {
        return row.github_repo_id === null && row.head_sha === null;
      }
      return (
        row.github_repo_id === input.githubRepoId &&
        row.watch_tree_sha === input.watchTreeShaByConstraint[constraint.id]
      );
    })
    .sort((left, right) => right.seq - left.seq);
  return matches[0]?.result === 'pass';
}

export function evaluateScopeGate(input: ScopeGateInput): ScopeGateResult {
  const diagnosis: string[] = [];
  const files = input.changedFiles;
  const changed = changedPaths(files);
  const fileCount = files.length;
  const isFork = input.headRepoId !== input.githubRepoId;
  const exceptions = activeExceptions(input.exceptions, input.now, input.githubRepoId);
  const owners = input.principals.filter(
    (principal) => principal.role === 'owner' && !principal.revoked_at,
  );
  const ownerIds = new Set(owners.map((principal) => principal.github_user_id));
  const ownerExempt = ownerIds.has(input.prAuthorGhId) && ownerIds.has(input.lastSenderGhId);
  const bots = input.profile.provenance_policy.allowlisted_bots;
  const bot = bots.find(
    (entry) =>
      entry.github_user_id === input.prAuthorGhId || entry.github_user_id === input.lastSenderGhId,
  );
  const outcome =
    input.scope !== null
      ? input.outcomes.find(
          (item) => item.id === input.scope?.outcome_id && item.status === 'active',
        )
      : bot
        ? input.outcomes.find((item) => item.id === bot.outcome_id && item.status === 'active')
        : undefined;
  const outcomeId = outcome?.id ?? input.scope?.outcome_id ?? bot?.outcome_id ?? null;

  const groups = new Set(
    changed.map((path) => pathGroupFor(path, input.profile.scope_gate.path_groups)),
  );
  const protectedHit = deletedPaths(files).some((path) =>
    input.profile.scope_gate.protected_deletions.some((glob) => globMatch(path, glob)),
  );

  let scopeStatus: ScopeStatus = 'ok';
  let exceptionId: string | null = null;
  let freezePrincipalId: string | null = null;
  let workerFault = false;

  const matchingOverride = exceptions.find((exception) => exception.scope_type === 'pr_override');
  const standing = exceptions.filter((exception) => exception.scope_type !== 'pr_override');

  const graceElapsed = input.now.getTime() - input.headPushedAt.getTime() >= 60_000;
  const missingProvenance = !ownerExempt && !bot && input.scope === null && !isFork && graceElapsed;

  const authorizedActors = new Set<number>([
    ...ownerIds,
    ...bots.map((entry) => entry.github_user_id),
  ]);
  if (input.scope) {
    authorizedActors.add(input.scope.holder_github_user_id);
  }
  const identityMismatch =
    !ownerExempt &&
    (!authorizedActors.has(input.prAuthorGhId) || !authorizedActors.has(input.lastSenderGhId));

  const senderPrincipal = input.principals.find(
    (principal) => principal.github_user_id === input.lastSenderGhId && !principal.revoked_at,
  );
  const authorPrincipal = input.principals.find(
    (principal) => principal.github_user_id === input.prAuthorGhId && !principal.revoked_at,
  );
  const frozenPrincipal = [senderPrincipal, authorPrincipal].find(
    (principal) => Boolean(principal?.frozen_at) && principal?.role !== 'owner',
  );

  if (fileCount > input.profile.scope_gate.red_max_files) {
    const overrideClears = matchingOverride !== undefined;
    const standingClears = standing.some((exception) =>
      standingExceptionCovers(exception, changed, outcomeId),
    );
    if (!overrideClears && !standingClears) {
      scopeStatus = 'fault';
      workerFault = true;
      diagnosis.push(
        `FAULT red_max_files exceeded (${fileCount} > ${input.profile.scope_gate.red_max_files})`,
      );
    } else {
      exceptionId =
        matchingOverride?.id ??
        standing.find((exception) => standingExceptionCovers(exception, changed, outcomeId))?.id ??
        null;
      diagnosis.push('red_max_files cleared by exception');
    }
  }

  if (protectedHit) {
    const overrideClears = matchingOverride?.allow_protected_deletions === true;
    if (!overrideClears) {
      scopeStatus = 'fault';
      workerFault = true;
      diagnosis.push('FAULT protected_deletions');
    } else {
      exceptionId = matchingOverride.id;
      diagnosis.push('protected_deletions cleared by pr_override');
    }
  }

  if (identityMismatch && !ownerExempt) {
    scopeStatus = 'fault';
    workerFault = true;
    diagnosis.push('FAULT SCOPE_IDENTITY_MISMATCH');
  }

  if (missingProvenance) {
    scopeStatus = 'fault';
    workerFault = true;
    diagnosis.push('FAULT missing provenance');
  }

  if (frozenPrincipal) {
    scopeStatus = 'fault';
    workerFault = true;
    diagnosis.push(`FAULT principal frozen (${frozenPrincipal.id})`);
  }

  if (
    input.scope &&
    input.outcomes.every((item) => item.id !== input.scope?.outcome_id || item.status !== 'active')
  ) {
    scopeStatus = 'fault';
    diagnosis.push('FAULT bound outcome inactive');
  }

  if (scopeStatus !== 'fault') {
    const spillsOutsideScope =
      !ownerExempt &&
      !bot &&
      input.scope !== null &&
      changed.some((path) => !pathCoveredByPrefixes(path, input.scope?.paths ?? []));
    const botSpill =
      bot &&
      outcome &&
      changed.some(
        (path) =>
          !pathCoveredByPrefixes(path, filterRepoPrefixes(outcome.watch_paths, input.githubRepoId)),
      );
    const amberFiles = fileCount > input.profile.scope_gate.amber_max_files;
    const amberGroups = groups.size > input.profile.scope_gate.amber_max_path_groups;
    if (isFork || spillsOutsideScope || botSpill || amberFiles || amberGroups) {
      const overrideClears = matchingOverride !== undefined;
      const standingClears =
        !isFork &&
        standing.some((exception) => standingExceptionCovers(exception, changed, outcomeId));
      if (overrideClears || standingClears) {
        exceptionId =
          matchingOverride?.id ??
          standing.find((exception) => standingExceptionCovers(exception, changed, outcomeId))
            ?.id ??
          null;
        diagnosis.push('spill cleared by exception');
      } else {
        scopeStatus = 'spill';
        if (isFork) diagnosis.push('SPILL fork PR');
        if (spillsOutsideScope) diagnosis.push('SPILL outside branch_scopes.paths');
        if (botSpill) diagnosis.push('SPILL outside bot outcome watch_paths');
        if (amberFiles) diagnosis.push(`SPILL amber_max_files (${fileCount})`);
        if (amberGroups) diagnosis.push(`SPILL amber_max_path_groups (${groups.size})`);
      }
    }
  }

  if (scopeStatus === 'ok' && exceptionId === null) {
    const covering = standing.find((exception) =>
      standingExceptionCovers(exception, changed, outcomeId),
    );
    if (covering) {
      exceptionId = covering.id;
    }
  }

  const touched: HardConstraint[] = [];
  for (const constraint of input.constraints) {
    if (constraint.status !== 'active' || constraint.surface === null) {
      continue;
    }
    const prefixes = filterRepoPrefixes(constraint.watch_paths, input.githubRepoId);
    const pathlessBlocking = constraint.watch_paths.length === 0 && constraint.blocks_merge;
    const touchedByPaths = prefixes.length > 0 && anyPathMatches(changed, prefixes);
    if (pathlessBlocking || touchedByPaths) {
      touched.push(constraint);
    }
  }

  let proofStatus: ProofStatus = 'verified';
  for (const constraint of touched) {
    if (!constraintSatisfied(constraint, input)) {
      proofStatus = 'pending';
      diagnosis.push(`PROOF pending ${constraint.id}`);
    }
  }
  if (matchingOverride?.waive_proof) {
    proofStatus = 'verified';
    exceptionId = matchingOverride.id;
    diagnosis.push('proof waived by pr_override');
  }

  if (scopeStatus === 'ok' && diagnosis.length === 0) {
    diagnosis.push('scope_status=ok');
  }
  diagnosis.unshift(`scope_status=${scopeStatus}`, `proof_status=${proofStatus}`);

  const onDefault = input.baseBranch === input.defaultBranch;
  let conclusion: ScopeGateResult['conclusion'] = 'success';
  if (input.enforcementStatus === 'notify_only') {
    conclusion = 'success';
  } else if (!onDefault) {
    conclusion = 'success';
  } else if (scopeStatus === 'ok' && proofStatus === 'verified') {
    conclusion = 'success';
  } else {
    conclusion = 'failure';
  }

  if (
    workerFault &&
    scopeStatus === 'fault' &&
    input.enforcementStatus !== 'notify_only' &&
    onDefault &&
    !isFork
  ) {
    const offender = senderPrincipal ?? authorPrincipal;
    if (offender && offender.role !== 'owner') {
      const unfrozenAt = offender.unfrozen_at ? new Date(offender.unfrozen_at).getTime() : 0;
      if (input.headPushedAt.getTime() > unfrozenAt) {
        freezePrincipalId = offender.id;
      }
    }
  }

  const summary = [
    `IntentMeans Scope Gate (${input.enforcementStatus})`,
    `scope_status=${scopeStatus} proof_status=${proofStatus}`,
    ...diagnosis.slice(2),
  ].join('\n');

  return {
    scopeStatus,
    proofStatus,
    conclusion,
    summary,
    diagnosis,
    exceptionId,
    outcomeId,
    touchedConstraints: touched.map((constraint) => constraint.id),
    freezePrincipalId,
  };
}

export function filesFingerprint(files: ChangedFile[]): string {
  const normalized = [...files]
    .map((file) => `${file.status}:${file.previous_path ?? ''}:${file.path}`)
    .sort((left, right) => left.localeCompare(right));
  return normalized.join('\n');
}

export function pathIsWatched(path: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => pathMatchesPrefix(path, prefix));
}
