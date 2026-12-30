import type { RepoPath } from './paths.js';

export type EnforcementStatus = 'notify_only' | 'enforced' | 'unprotected';
export type WorkflowMode = 'pr_gated' | 'trunk_direct';
export type PrincipalRole = 'owner' | 'worker' | 'delegated_closer';
type OutcomeStatus = 'active' | 'achieved' | 'retired';
type ConstraintStatus = 'active' | 'retired';
export type ScopeStatus = 'ok' | 'spill' | 'fault';
export type ProofStatus = 'verified' | 'pending';
type EvidenceTier = 'agent_harness' | 'real_surface_verdict';
export type ReviewSurface = 'web_reviewed' | 'headset_worn' | 'automated';
export type EnvironmentTier = 'offline_ci' | 'local_gpu' | 'headset_live';
export const ENVIRONMENT_TIERS = [
  'offline_ci',
  'local_gpu',
  'headset_live',
] as const satisfies readonly EnvironmentTier[];
type EvidenceEnvironmentCounts = {
  pass: number;
  fail: number;
  partial: number;
  info: number;
};
export type EvidenceByEnvironment = Partial<Record<EnvironmentTier, EvidenceEnvironmentCounts>>;
export type DecisionStatus =
  'open' | 'awaiting_real_surface' | 'certified' | 'revisit_flagged' | 'retired';
type SelectWinnerResult = 'pass' | 'fail' | 'tweak';

export type Surface = {
  id: string;
  accepted_kinds: string[];
  metrics_schema: string[];
};

type AllowlistedBot = {
  github_user_id: number;
  outcome_id: string;
  label?: string;
};

export type DomainProfile = {
  surfaces: Surface[];
  scope_gate: {
    path_groups: string[];
    amber_max_files: number;
    amber_max_path_groups: number;
    red_max_files: number;
    protected_deletions: string[];
    max_exception_ttl_hours: number;
    max_open_scopes_per_principal: number;
  };
  provenance_policy: {
    allowlisted_bots: AllowlistedBot[];
  };
  attention_budget: {
    max_open_real_surface: number;
    max_pending_prs_per_surface: number;
  };
  alert_webhook_url?: string;
};

export type Outcome = {
  id: string;
  definition_sha256: string;
  observable: string;
  proof: string;
  watch_paths?: RepoPath[];
  surface?: string;
  status: OutcomeStatus;
  rationale?: string;
  parent_outcome_id?: string;
  domain?: string;
  requires_review_surface?: ReviewSurface;
};

export type HardConstraint = {
  id: string;
  definition_sha256: string;
  invariant: string;
  watch_paths: RepoPath[];
  surface: string | null;
  blocks_merge: boolean;
  status: ConstraintStatus;
  rationale?: string;
  requires_review_surface?: ReviewSurface;
};

export type DecisionContender = {
  id: string;
  label: string;
  github_repo_id: number;
  ref: string;
  ref_verified: boolean;
  launch_handle?: string;
};

export type DecisionBudget = {
  max_rounds: number;
};

export type DecisionVerdict = {
  winner_id?: string;
  github_repo_id?: number;
  head_sha?: string;
  certified_tree_sha?: string;
  /** Exact prefixes hashed into certified_tree_sha, in github_repo_id. Absent on older verdicts. */
  certified_prefixes?: string[];
  /** Where certified_prefixes came from. Set whenever they are. */
  certified_prefixes_from?: 'constraints' | 'scope';
  result: SelectWinnerResult;
  rationale: string;
  assumptions: string[];
  tier: EvidenceTier;
  actor_id: string;
  at: string;
  review_surface?: ReviewSurface;
  environment_tier?: EnvironmentTier;
};

export type DecisionTrigger = {
  kind: 'on_intent_change' | 'on_contradicting_evidence' | 'on_ttl';
  target_id?: string;
  review_after?: string;
};

export type DecisionRecord = {
  id: string;
  outcome_id: string;
  surface: string;
  constraint_ids: string[];
  status: DecisionStatus;
  question: string;
  budget: DecisionBudget | null;
  contenders: DecisionContender[];
  provisional_contender_id: string | null;
  verdict: DecisionVerdict | null;
  triggers: DecisionTrigger[];
  supersedes_id: string | null;
  external_ref: string | null;
  version: number;
};

export type CloserScope = {
  constraint_ids: string[];
  surfaces: string[];
};

export type IntentSnapshot = {
  version: number;
  purpose: string;
  end_state: string;
  outcomes: Outcome[];
  constraints: HardConstraint[];
  forbidden: string[];
  unlocked: string[];
};

export type ChangedFile = {
  path: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  previous_path?: string;
  sha?: string;
};

export const DEFAULT_PROFILE: DomainProfile = {
  surfaces: [],
  scope_gate: {
    path_groups: ['**'],
    amber_max_files: 20,
    amber_max_path_groups: 2,
    red_max_files: 50,
    protected_deletions: [],
    max_exception_ttl_hours: 168,
    max_open_scopes_per_principal: 5,
  },
  provenance_policy: {
    allowlisted_bots: [],
  },
  attention_budget: {
    max_open_real_surface: 5,
    max_pending_prs_per_surface: 10,
  },
};
