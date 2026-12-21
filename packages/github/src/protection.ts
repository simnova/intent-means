export type ProtectionStatus = 'protected' | 'unprotected' | 'unknown';

export type ProtectionSource = 'classic' | 'ruleset';

export type DefaultBranchProtection = {
  status: ProtectionStatus;
  checked_at: string;
  sources: ProtectionSource[];
  reasons: string[];
};

export type ClassicBranchProtection = {
  required_pull_request_reviews?: unknown;
  lock_branch?: { enabled?: boolean };
  restrictions?: unknown;
  required_status_checks?: {
    strict?: boolean;
    checks?: Array<{ context: string; app_id?: number }>;
  };
};

export type BranchRule = {
  type: string;
  parameters?: Record<string, unknown>;
  ruleset_id?: number;
  ruleset_source?: string;
  ruleset_source_type?: string;
};

export type RepositoryRuleset = {
  id?: number;
  name?: string;
  target?: string;
  enforcement?: string;
  conditions?: {
    ref_name?: {
      include?: string[];
      exclude?: string[];
    };
  };
  rules?: BranchRule[];
  bypass_actors?: unknown[];
};

export type FetchOutcome<T> =
  { kind: 'ok'; value: T } | { kind: 'missing' } | { kind: 'unavailable'; status?: number };

const DIRECT_PUSH_RULE_TYPES = new Set(['pull_request', 'update']);

export function classicBlocksDirectPushes(
  protection: ClassicBranchProtection | null | undefined,
): boolean {
  if (!protection) {
    return false;
  }
  if (protection.required_pull_request_reviews != null) {
    return true;
  }
  if (protection.lock_branch?.enabled === true) {
    return true;
  }
  return protection.restrictions != null;
}

export function rulesBlockDirectPushes(rules: BranchRule[] | null | undefined): boolean {
  return (rules ?? []).some((rule) => DIRECT_PUSH_RULE_TYPES.has(rule.type));
}

export function parseClassicBranchProtection(body: unknown): ClassicBranchProtection | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }
  return body as ClassicBranchProtection;
}

export function parseBranchRules(body: unknown): BranchRule[] {
  if (!Array.isArray(body)) {
    return [];
  }
  return body.filter((entry): entry is BranchRule => {
    return Boolean(
      entry && typeof entry === 'object' && typeof (entry as BranchRule).type === 'string',
    );
  });
}

export function parseRepositoryRulesets(body: unknown): RepositoryRuleset[] {
  if (!Array.isArray(body)) {
    return [];
  }
  return body.filter((entry): entry is RepositoryRuleset => {
    return Boolean(entry && typeof entry === 'object');
  });
}

function patternMatchesBranch(pattern: string, defaultBranch: string): boolean {
  if (pattern === '~ALL' || pattern === '~DEFAULT_BRANCH') {
    return true;
  }
  const stripped = pattern.replace(/^refs\/heads\//, '');
  if (stripped === defaultBranch) {
    return true;
  }
  if (!stripped.includes('*')) {
    return false;
  }
  const escaped = stripped.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(defaultBranch);
}

export function rulesetTargetsDefaultBranch(
  ruleset: RepositoryRuleset,
  defaultBranch: string,
): boolean {
  if (ruleset.target && ruleset.target !== 'branch') {
    return false;
  }
  if (ruleset.enforcement && ruleset.enforcement !== 'active') {
    return false;
  }
  const include = ruleset.conditions?.ref_name?.include ?? [];
  const exclude = ruleset.conditions?.ref_name?.exclude ?? [];
  if (include.length === 0) {
    return false;
  }
  const included = include.some((pattern) => patternMatchesBranch(pattern, defaultBranch));
  const excluded = exclude.some((pattern) => patternMatchesBranch(pattern, defaultBranch));
  return included && !excluded;
}

export function rulesFromRulesets(
  rulesets: RepositoryRuleset[],
  defaultBranch: string,
): BranchRule[] {
  const rules: BranchRule[] = [];
  for (const ruleset of rulesets) {
    if (!rulesetTargetsDefaultBranch(ruleset, defaultBranch)) {
      continue;
    }
    for (const rule of ruleset.rules ?? []) {
      rules.push({
        ...rule,
        ...(typeof ruleset.id === 'number' ? { ruleset_id: ruleset.id } : {}),
      });
    }
  }
  return rules;
}

export function evaluateDefaultBranchProtection(args: {
  classic: FetchOutcome<ClassicBranchProtection | null>;
  rules: FetchOutcome<BranchRule[]>;
  rulesets?: FetchOutcome<RepositoryRuleset[]>;
  defaultBranch: string;
  checkedAt?: string;
}): DefaultBranchProtection {
  const checked_at = args.checkedAt ?? new Date().toISOString();
  const sources: ProtectionSource[] = [];
  const reasons: string[] = [];

  const classicAvailable = args.classic.kind !== 'unavailable';
  const rulesAvailable = args.rules.kind !== 'unavailable';
  const rulesetsAvailable = args.rulesets ? args.rulesets.kind !== 'unavailable' : true;

  const classicProtected =
    args.classic.kind === 'ok' && classicBlocksDirectPushes(args.classic.value);
  if (classicProtected) {
    sources.push('classic');
  }

  const effectiveRules: BranchRule[] = [];
  if (args.rules.kind === 'ok') {
    effectiveRules.push(...args.rules.value);
  }
  if (args.rulesets?.kind === 'ok') {
    effectiveRules.push(...rulesFromRulesets(args.rulesets.value, args.defaultBranch));
  }
  const rulesetProtected = rulesBlockDirectPushes(effectiveRules);
  if (rulesetProtected) {
    sources.push('ruleset');
  }

  if (classicProtected || rulesetProtected) {
    return { status: 'protected', checked_at, sources, reasons };
  }

  if (!classicAvailable && !rulesAvailable && !rulesetsAvailable) {
    reasons.push('GitHub branch protection and ruleset APIs were unavailable');
    return { status: 'unknown', checked_at, sources, reasons };
  }

  if (!classicAvailable || !rulesAvailable) {
    reasons.push(
      'Could not fully verify default-branch protection; treating the branch as unprotected until GitHub responds',
    );
    return { status: 'unknown', checked_at, sources, reasons };
  }

  reasons.push(
    `Default branch ${args.defaultBranch} allows direct pushes. Enable classic branch protection with "Require a pull request before merging", or an active repository ruleset with a pull_request rule targeting the default branch.`,
  );
  return { status: 'unprotected', checked_at, sources, reasons };
}

export function requiredCheckPinned(args: {
  classic: ClassicBranchProtection | null;
  rules: BranchRule[];
  checkName: string;
  appId: number;
}): boolean {
  const classicPinned = (args.classic?.required_status_checks?.checks ?? []).some(
    (check) => check.context === args.checkName && check.app_id === args.appId,
  );
  if (classicPinned) {
    return true;
  }
  return args.rules.some((rule) => {
    if (rule.type !== 'required_status_checks') {
      return false;
    }
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks)) {
      return false;
    }
    return checks.some((check) => {
      if (!check || typeof check !== 'object') {
        return false;
      }
      const row = check as { context?: unknown; integration_id?: unknown };
      return row.context === args.checkName && row.integration_id === args.appId;
    });
  });
}
