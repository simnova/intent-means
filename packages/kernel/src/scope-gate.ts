import { certifiedTreeDiagnosis, matchDecisionsForPull, resolveContenderId } from './decision.js';
import { sha256Hex } from './hash.js';
import {
  anyPathMatches,
  filterRepoPrefixes,
  globMatch,
  pathCoveredByPrefixes,
  pathGroupFor,
} from './paths.js';
import type {
  ChangedFile,
  DecisionRecord,
  DomainProfile,
  EnforcementStatus,
  HardConstraint,
  Outcome,
  ProofStatus,
  ScopeStatus,
} from './types.js';

type ScopeGatePrincipal = {
  id: string;
  role: 'owner' | 'worker' | 'delegated_closer';
  github_user_id: number | null;
  frozen_at: string | null;
  unfrozen_at: string | null;
  revoked_at: string | null;
};

type ScopeGateScope = {
  holder_id: string;
  holder_github_user_id: number | null;
  outcome_id: string;
  paths: string[];
  decision_id?: string | null;
  contender_id?: string | null;
};

type ScopeGateException = {
  id: string;
  github_repo_id: number | null;
  scope_type: 'pr_override' | 'paths' | 'outcome';
  scope_value: Record<string, unknown>;
  allow_protected_deletions: boolean;
  waive_proof: boolean;
  expires_at: string;
  revoked_at: string | null;
};

type ScopeGateEvidence = {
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
  review_surface?: string | null;
  // True only for rows recorded before migration 011 added review_surface;
  // their NULL surface keeps the prior (legacy) meaning. Post-011 NULL rows
  // (surface omitted by the caller) are unspecified and never satisfy a
  // worn-headset requirement.
  review_surface_legacy?: boolean;
};

type ScopeGateInput = {
  enforcementStatus: EnforcementStatus;
  defaultBranch: string;
  baseBranch: string;
  githubRepoId: number;
  headRepoId: number;
  prNumber?: number;
  headSha?: string;
  headBranch?: string;
  filesFingerprintSha256?: string;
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
  decisions?: DecisionRecord[];
  decisionTreeShaById?: Record<string, string>;
  now: Date;
  headPushedAt: Date;
};

type ScopeGateResult = {
  scopeStatus: ScopeStatus;
  proofStatus: ProofStatus;
  conclusion: 'success' | 'failure' | 'action_required';
  summary: string;
  diagnosis: string[];
  exceptionId: string | null;
  outcomeId: string | null;
  touchedConstraints: string[];
  freezePrincipalId: string | null;
  provenancePending: boolean;
  unattributedFault: boolean;
  matchedDecisionIds: string[];
};

type MergeGroupGateInput = {
  enforcementStatus: EnforcementStatus;
  githubRepoId: number;
  headSha: string;
  changedFiles: ChangedFile[];
  /**
   * Why `changedFiles` may be missing part of the group, or null when it is complete.
   * When set, every active merge-blocking constraint watching this repo counts as touched.
   */
  rangeGap?: string | null;
  profile: DomainProfile;
  constraints: HardConstraint[];
  evidence: ScopeGateEvidence[];
  watchTreeShaByConstraint: Record<string, string>;
  decisions: DecisionRecord[];
  decisionTreeShaById: Record<string, string>;
  outcomes: Outcome[];
};

type MergeGroupGateResult = {
  proofStatus: ProofStatus;
  conclusion: 'success' | 'failure' | 'action_required';
  summary: string;
  diagnosis: string[];
  touchedConstraints: string[];
  matchedDecisionIds: string[];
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
  const paths: string[] = [];
  for (const file of files) {
    paths.push(file.path);
    if (file.status === 'renamed' && file.previous_path && file.previous_path !== file.path) {
      paths.push(file.previous_path);
    }
  }
  return paths;
}

function standingExceptionCovers(
  exception: ScopeGateException,
  changed: string[],
  outcomeId: string | null,
  outcomes: Outcome[],
  githubRepoId: number,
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
    if (
      typeof exception.scope_value.outcome_id !== 'string' ||
      exception.scope_value.outcome_id !== outcomeId
    ) {
      return false;
    }
    const outcome = outcomes.find((item) => item.id === outcomeId);
    const prefixes = filterRepoPrefixes(outcome?.watch_paths, githubRepoId);
    if (prefixes.length === 0) {
      return true;
    }
    return changed.every((path) => pathCoveredByPrefixes(path, prefixes));
  }
  return false;
}

function matchingPrOverride(
  exceptions: ScopeGateException[],
  prNumber: number | undefined,
  fingerprint: string | undefined,
  headSha: string | undefined,
): ScopeGateException | undefined {
  if (prNumber === undefined || !fingerprint) {
    return undefined;
  }
  return exceptions.find((exception) => {
    if (exception.scope_type !== 'pr_override') {
      return false;
    }
    if (exception.scope_value.pr_number !== prNumber) {
      return false;
    }
    if (exception.scope_value.files_fingerprint_sha256 !== fingerprint) {
      return false;
    }
    // H3 hardening: require a full 40-char head SHA; reject overrides missing it.
    const overrideHead = exception.scope_value.head_sha;
    if (typeof overrideHead !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(overrideHead)) {
      return false;
    }
    if (!headSha || !/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) {
      return false;
    }
    if (overrideHead.toLowerCase() !== headSha.toLowerCase()) {
      return false;
    }
    return true;
  });
}

export function reviewSurfaceSatisfies(
  required: string | null | undefined,
  actual: string | null | undefined,
  options?: { legacyNull?: boolean },
): boolean {
  if (!required) {
    return true;
  }
  // A NULL surface satisfies a requirement only for legacy rows recorded
  // before review_surface existed (migration 011), which callers flag via
  // legacyNull. A post-011 verdict whose caller omitted the surface is
  // stored NULL/unspecified and must NOT satisfy a headset_worn
  // requirement — only an explicit headset_worn verdict does. An explicit
  // web_reviewed (or automated) verdict never satisfies headset_worn.
  if (actual === null || actual === undefined) {
    return options?.legacyNull === true;
  }
  return actual === required;
}

export function verdictMeetsReviewSurface(
  result: string,
  required: string | null | undefined,
  actual: string | null | undefined,
  options?: { legacyNull?: boolean },
): boolean {
  return result !== 'pass' || reviewSurfaceSatisfies(required, actual, options);
}

export function constraintSatisfied(
  constraint: HardConstraint,
  input: {
    profile: DomainProfile;
    evidence: ScopeGateEvidence[];
    githubRepoId: number;
    watchTreeShaByConstraint: Record<string, string>;
  },
): boolean {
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
      if (
        !verdictMeetsReviewSurface(
          row.result,
          constraint.requires_review_surface,
          row.review_surface,
          {
            legacyNull: row.review_surface_legacy === true,
          },
        )
      ) {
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

function touchedConstraintsFor(
  constraints: HardConstraint[],
  githubRepoId: number,
  changed: string[],
): HardConstraint[] {
  const touched: HardConstraint[] = [];
  for (const constraint of constraints) {
    if (constraint.status !== 'active' || constraint.surface === null) {
      continue;
    }
    const prefixes = filterRepoPrefixes(constraint.watch_paths, githubRepoId);
    const pathlessBlocking = constraint.watch_paths.length === 0 && constraint.blocks_merge;
    const touchedByPaths = prefixes.length > 0 && anyPathMatches(changed, prefixes);
    if (pathlessBlocking || touchedByPaths) {
      touched.push(constraint);
    }
  }
  return touched;
}

function applyDecisionGate(args: {
  decisions: DecisionRecord[];
  constraints: HardConstraint[];
  githubRepoId: number;
  changed: string[];
  outcomeId: string | null;
  scope: ScopeGateScope | null;
  headBranch: string;
  headSha: string;
  decisionTreeShaById: Record<string, string>;
}): {
  matched: DecisionRecord[];
  supersededFault: boolean;
  proofPending: boolean;
  diagnosis: string[];
} {
  const diagnosis: string[] = [];
  const matched = matchDecisionsForPull({
    decisions: args.decisions,
    outcomeId: args.outcomeId,
    changedPaths: args.changed,
    scopePaths: args.scope?.paths ?? null,
    scopeDecisionId: args.scope?.decision_id ?? null,
    scopeContenderId: args.scope?.contender_id ?? null,
    headBranch: args.headBranch,
    headSha: args.headSha,
    constraints: args.constraints,
    githubRepoId: args.githubRepoId,
  });
  let supersededFault = false;
  let proofPending = false;
  for (const decision of matched) {
    const contenderId = resolveContenderId({
      decision,
      githubRepoId: args.githubRepoId,
      headBranch: args.headBranch,
      headSha: args.headSha,
      scopeContenderId: args.scope?.contender_id ?? null,
    });
    if (decision.status === 'retired') {
      supersededFault = true;
      diagnosis.push(`FAULT Decision ${decision.id} retired`);
      continue;
    }
    if (decision.status === 'certified') {
      const winnerId = decision.verdict?.winner_id ?? null;
      if (winnerId && contenderId && winnerId !== contenderId) {
        supersededFault = true;
        diagnosis.push(`FAULT Decision ${decision.id} winner is ${winnerId}`);
        continue;
      }
      if (winnerId && !contenderId) {
        supersededFault = true;
        diagnosis.push(`FAULT Decision ${decision.id} contender unresolved`);
        continue;
      }
      const treeDiagnosis = certifiedTreeDiagnosis(
        decision,
        args.constraints,
        args.githubRepoId,
        args.decisionTreeShaById[decision.id],
      );
      if (treeDiagnosis) {
        proofPending = true;
        diagnosis.push(treeDiagnosis);
      }
      continue;
    }
    proofPending = true;
    diagnosis.push(`PROOF pending Decision ${decision.id} is ${decision.status}`);
  }
  return { matched, supersededFault, proofPending, diagnosis };
}

/**
 * The active principals a GitHub user ID can stand for on this PR. Workers may share one
 * ID, so an owner wins, then the scope's holder. More than one result means the ID is ambiguous.
 */
function principalsForGithubUser(
  principals: ScopeGatePrincipal[],
  scope: ScopeGateScope | null,
  githubUserId: number,
): ScopeGatePrincipal[] {
  const active = principals.filter(
    (principal) => principal.github_user_id === githubUserId && !principal.revoked_at,
  );
  const resolved =
    active.find((principal) => principal.role === 'owner') ??
    active.find((principal) => principal.id === scope?.holder_id);
  return resolved ? [resolved] : active;
}

export function evaluateScopeGate(input: ScopeGateInput): ScopeGateResult {
  // Ignore scopes held by revoked principals.
  if (input.scope) {
    const holder = input.principals.find((principal) => principal.id === input.scope?.holder_id);
    if (!holder || holder.revoked_at) {
      input.scope = null;
    }
  }
  const diagnosis: string[] = [];
  const files = input.changedFiles;
  const changed = changedPaths(files);
  const fileCount = files.length;
  const isFork = input.headRepoId !== input.githubRepoId;
  const exceptions = activeExceptions(input.exceptions, input.now, input.githubRepoId);
  const owners = input.principals.filter(
    (principal) => principal.role === 'owner' && !principal.revoked_at,
  );
  const ownerIds = new Set(
    owners.map((principal) => principal.github_user_id).filter((id): id is number => id !== null),
  );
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
  let unattributedFault = false;

  const fingerprint = input.filesFingerprintSha256 ?? filesFingerprintSha256(files);
  const matchingOverride = matchingPrOverride(
    exceptions,
    input.prNumber,
    fingerprint,
    input.headSha,
  );
  const standing = exceptions.filter((exception) => exception.scope_type !== 'pr_override');

  const graceElapsed = input.now.getTime() - input.headPushedAt.getTime() >= 60_000;
  const requiresScope = !ownerExempt && !bot && input.scope === null && !isFork;
  const provenancePending =
    requiresScope && !graceElapsed && input.enforcementStatus !== 'notify_only';

  const authorizedActors = new Set<number>([
    ...ownerIds,
    ...bots.map((entry) => entry.github_user_id),
  ]);
  if (input.scope && input.scope.holder_github_user_id !== null) {
    authorizedActors.add(input.scope.holder_github_user_id);
  }
  const identityMismatch =
    !isFork &&
    !ownerExempt &&
    (!authorizedActors.has(input.prAuthorGhId) || !authorizedActors.has(input.lastSenderGhId));

  const senders = principalsForGithubUser(input.principals, input.scope, input.lastSenderGhId);
  const authors = principalsForGithubUser(input.principals, input.scope, input.prAuthorGhId);
  // An ambiguous ID counts as frozen only when every principal it can stand for is frozen.
  const frozenPrincipals =
    [senders, authors].find(
      (candidates) =>
        candidates.length > 0 &&
        candidates.every((principal) => principal.frozen_at && principal.role !== 'owner'),
    ) ?? [];

  if (fileCount > input.profile.scope_gate.red_max_files) {
    const overrideClears = matchingOverride !== undefined;
    const standingClears = standing.some((exception) =>
      standingExceptionCovers(exception, changed, outcomeId, input.outcomes, input.githubRepoId),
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
        standing.find((exception) =>
          standingExceptionCovers(
            exception,
            changed,
            outcomeId,
            input.outcomes,
            input.githubRepoId,
          ),
        )?.id ??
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

  if (identityMismatch && !provenancePending) {
    scopeStatus = 'fault';
    workerFault = true;
    diagnosis.push('FAULT SCOPE_IDENTITY_MISMATCH');
  }

  if (provenancePending) {
    scopeStatus = 'fault';
    diagnosis.push('provenance pending (60s webhook grace)');
  } else if (requiresScope && graceElapsed) {
    scopeStatus = 'fault';
    workerFault = true;
    diagnosis.push('FAULT missing provenance');
  }

  if (frozenPrincipals.length > 0) {
    scopeStatus = 'fault';
    workerFault = true;
    diagnosis.push(
      `FAULT principal frozen (${frozenPrincipals.map((principal) => principal.id).join(', ')})`,
    );
  }

  if (
    input.scope &&
    input.outcomes.every((item) => item.id !== input.scope?.outcome_id || item.status !== 'active')
  ) {
    scopeStatus = 'fault';
    diagnosis.push('FAULT bound outcome inactive');
  }

  if (bot && input.scope === null && !ownerExempt) {
    const botOutcome = input.outcomes.find((item) => item.id === bot.outcome_id);
    if (!botOutcome || botOutcome.status !== 'active') {
      scopeStatus = 'fault';
      diagnosis.push('FAULT bound outcome inactive');
    }
  }

  const decisionGate = applyDecisionGate({
    decisions: input.decisions ?? [],
    constraints: input.constraints,
    githubRepoId: input.githubRepoId,
    changed,
    outcomeId,
    scope: input.scope,
    headBranch: input.headBranch ?? '',
    headSha: input.headSha ?? '',
    decisionTreeShaById: input.decisionTreeShaById ?? {},
  });
  if (decisionGate.supersededFault) {
    scopeStatus = 'fault';
    diagnosis.push(...decisionGate.diagnosis.filter((line) => line.startsWith('FAULT')));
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
        standing.some((exception) =>
          standingExceptionCovers(
            exception,
            changed,
            outcomeId,
            input.outcomes,
            input.githubRepoId,
          ),
        );
      if (overrideClears || standingClears) {
        exceptionId =
          matchingOverride?.id ??
          standing.find((exception) =>
            standingExceptionCovers(
              exception,
              changed,
              outcomeId,
              input.outcomes,
              input.githubRepoId,
            ),
          )?.id ??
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
      standingExceptionCovers(exception, changed, outcomeId, input.outcomes, input.githubRepoId),
    );
    if (covering) {
      exceptionId = covering.id;
    } else if (matchingOverride) {
      exceptionId = matchingOverride.id;
    }
  }

  const touched = touchedConstraintsFor(input.constraints, input.githubRepoId, changed);

  let proofStatus: ProofStatus = 'verified';
  for (const constraint of touched) {
    if (
      !constraintSatisfied(constraint, {
        profile: input.profile,
        evidence: input.evidence,
        githubRepoId: input.githubRepoId,
        watchTreeShaByConstraint: input.watchTreeShaByConstraint,
      })
    ) {
      proofStatus = 'pending';
      diagnosis.push(`PROOF pending ${constraint.id}`);
    }
  }
  if (decisionGate.proofPending) {
    proofStatus = 'pending';
    diagnosis.push(...decisionGate.diagnosis.filter((line) => line.startsWith('PROOF')));
  }
  if (matchingOverride?.waive_proof && !decisionGate.supersededFault) {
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
    !isFork &&
    !decisionGate.supersededFault
  ) {
    if (input.lastSenderGhId === 0) {
      unattributedFault = true;
      diagnosis.push('UNATTRIBUTED_FAULT');
    } else {
      // An ambiguous sender must not shift the blame to the author.
      const suspects = senders.some((principal) => principal.role !== 'owner') ? senders : authors;
      const offender =
        suspects.length === 1 && suspects[0]?.role !== 'owner' ? suspects[0] : undefined;
      if (offender) {
        const unfrozenAt = offender.unfrozen_at ? new Date(offender.unfrozen_at).getTime() : 0;
        if (input.headPushedAt.getTime() > unfrozenAt) {
          freezePrincipalId = offender.id;
        } else {
          unattributedFault = true;
          diagnosis.push('UNATTRIBUTED_FAULT');
        }
      } else {
        unattributedFault = true;
        diagnosis.push('UNATTRIBUTED_FAULT');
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
    provenancePending,
    unattributedFault,
    matchedDecisionIds: decisionGate.matched.map((decision) => decision.id),
  };
}

export function evaluateMergeGroupGate(input: MergeGroupGateInput): MergeGroupGateResult {
  const diagnosis: string[] = [];
  const changed = changedPaths(input.changedFiles);
  let touched = touchedConstraintsFor(input.constraints, input.githubRepoId, changed);
  let decisionPaths = changed;
  if (input.rangeGap) {
    diagnosis.push(
      `RANGE incomplete: ${input.rangeGap}; treating every merge-blocking constraint in this repo as touched`,
    );
    const seen = new Set(touched.map((constraint) => constraint.id));
    const blocking = input.constraints.filter(
      (constraint) => constraint.status === 'active' && constraint.blocks_merge,
    );
    const assumedPaths = blocking.flatMap((constraint) =>
      filterRepoPrefixes(constraint.watch_paths, input.githubRepoId),
    );
    const assumed = touchedConstraintsFor(blocking, input.githubRepoId, assumedPaths);
    touched = [...touched, ...assumed.filter((constraint) => !seen.has(constraint.id))];
    // Decisions on those constraints could be hidden by the same gap.
    decisionPaths = [...changed, ...assumedPaths];
  }
  let proofStatus: ProofStatus = 'verified';
  for (const constraint of touched) {
    if (
      !constraintSatisfied(constraint, {
        profile: input.profile,
        evidence: input.evidence,
        githubRepoId: input.githubRepoId,
        watchTreeShaByConstraint: input.watchTreeShaByConstraint,
      })
    ) {
      proofStatus = 'pending';
      diagnosis.push(`PROOF pending ${constraint.id}`);
    }
  }

  const matchedIds: string[] = [];
  for (const decision of input.decisions) {
    if (decision.status === 'retired') {
      continue;
    }
    const outcome = input.outcomes.find(
      (item) => item.id === decision.outcome_id && item.status === 'active',
    );
    if (!outcome) {
      continue;
    }
    const gate = applyDecisionGate({
      decisions: [decision],
      constraints: input.constraints,
      githubRepoId: input.githubRepoId,
      changed: decisionPaths,
      outcomeId: outcome.id,
      scope: null,
      headBranch: '',
      headSha: input.headSha,
      decisionTreeShaById: input.decisionTreeShaById,
    });
    if (gate.matched.length === 0) {
      continue;
    }
    matchedIds.push(decision.id);
    if (decision.status !== 'certified') {
      proofStatus = 'pending';
      diagnosis.push(`PROOF pending Decision ${decision.id} is ${decision.status}`);
      continue;
    }
    const treeDiagnosis = certifiedTreeDiagnosis(
      decision,
      input.constraints,
      input.githubRepoId,
      input.decisionTreeShaById[decision.id],
    );
    if (treeDiagnosis) {
      proofStatus = 'pending';
      diagnosis.push(treeDiagnosis);
    }
  }

  diagnosis.unshift(`proof_status=${proofStatus}`);
  const conclusion: MergeGroupGateResult['conclusion'] =
    input.enforcementStatus === 'notify_only' || proofStatus === 'verified' ? 'success' : 'failure';
  return {
    proofStatus,
    conclusion,
    summary: [
      `IntentMeans Scope Gate merge_group (${input.enforcementStatus})`,
      `proof_status=${proofStatus}`,
      ...diagnosis.slice(1),
    ].join('\n'),
    diagnosis,
    touchedConstraints: touched.map((constraint) => constraint.id),
    matchedDecisionIds: matchedIds,
  };
}

function filesFingerprint(files: ChangedFile[]): string {
  const normalized = [...files]
    .map((file) => `${file.status}:${file.previous_path ?? ''}:${file.path}:${file.sha ?? ''}`)
    .sort((left, right) => left.localeCompare(right));
  return normalized.join('\n');
}

export function filesFingerprintSha256(files: ChangedFile[]): string {
  return sha256Hex(filesFingerprint(files));
}
