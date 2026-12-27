import type { ActiveWorkEntry } from './capsule-coordination.js';
import type { EvidenceByEnvironment } from './types.js';

/**
 * Legacy fields an additive field may displace under budget pressure.
 * Definitions, aliases, decisions, exceptions, outcomes and constraints
 * are never in this list.
 */
type AdditiveLegacyFields = {
  purpose: string;
  end_state: string;
  forbidden: string[];
  unlocked: string[];
  repos: unknown[];
  bounded_contexts: Array<Record<string, unknown>>;
  branch_scopes: unknown[];
};

type AdditiveCapsuleBody = AdditiveLegacyFields & {
  truncated: boolean;
  budget_trimmed: string[];
  active_work?: ActiveWorkEntry[];
  active_work_omitted?: number;
  active_work_context_only_count?: number;
  related_contexts?: string[];
  related_constraints?: Array<Record<string, unknown>>;
  related_constraint_ids?: string[];
  related_constraints_tokens?: number;
  evidence_by_environment?: EvidenceByEnvironment;
  session_ref?: Record<string, unknown>;
  deferred?: string[];
  truncated_legacy?: boolean;
};

export type AdditiveArgs = {
  body: AdditiveCapsuleBody;
  /** True when the final serialized capsule (etag included) fits 1500. */
  fin: () => boolean;
  recompute: () => void;
  getSurrenders: () => Array<() => void>;
  setSurrenders: (steps: Array<() => void>) => void;
  /** False when the capsule was untruncated before additive fields. */
  canSurrender: boolean;
  refill: () => void;
  activeWork: ActiveWorkEntry[];
  /** Repo id per activeWork entry, aligned by index; matches branch_scopes rows on repo+branch. */
  activeWorkRepoIds?: number[];
  contextOnlyCount: number;
  relatedContextKeys: string[];
  /** Top-5 related rows without `via`, already in output shape. */
  relatedTop: Array<Record<string, unknown>>;
  noConstraintMatched: boolean;
  sessionTaskMode: boolean;
  evidenceByEnvironment?: EvidenceByEnvironment;
  includeSession: boolean;
  sessionEtag: string;
  approxTokensOf: (value: unknown) => number;
};

const METADATA_TRIMMED =
  /^(purpose|end_state|forbidden|unlocked|repos)$|watch_paths$|metadata$|examples$|compact_fields$/u;

/** Trimmed-field names that do not count as task-content loss in session mode. */
export function isMetadataTrimmed(name: string): boolean {
  return METADATA_TRIMMED.test(name);
}

function snapshotLegacy(body: AdditiveCapsuleBody): AdditiveLegacyFields {
  return {
    purpose: body.purpose,
    end_state: body.end_state,
    forbidden: body.forbidden,
    unlocked: body.unlocked,
    repos: body.repos,
    bounded_contexts: body.bounded_contexts,
    branch_scopes: body.branch_scopes,
  };
}

/**
 * Add parallel-prep fields after the legacy capsule has been built and
 * budget-trimmed exactly as before. Each field is checked against the
 * final 1500-token size; on overflow, legacy fields are surrendered in
 * the caller-supplied order (never glossary definitions/aliases,
 * decisions, exceptions, outcomes or constraints), and if it still does
 * not fit the field is omitted with the legacy body restored.
 */
export function applyAdditiveFields(args: AdditiveArgs): void {
  const { body } = args;
  const canSurrender = args.canSurrender;
  const fin = (): boolean => args.fin();
  const recompute = (): void => args.recompute();

  const add = (apply: () => void, undo: () => void, maySurrender: boolean): boolean => {
    const snap = snapshotLegacy(body);
    const budgetTrimmedBefore = [...body.budget_trimmed];
    apply();
    recompute();
    if (fin()) {
      return true;
    }
    if (maySurrender && canSurrender) {
      for (const step of args.getSurrenders()) {
        step();
        recompute();
        if (fin()) {
          return true;
        }
      }
    }
    undo();
    Object.assign(body, snap);
    body.budget_trimmed.length = 0;
    body.budget_trimmed.push(...budgetTrimmedBefore);
    recompute();
    return false;
  };

  // 1. active_work (branch_scopes may be surrendered only for this field)
  if (args.activeWork.length > 0) {
    const entries = args.activeWork;
    const baseSurrenders = args.getSurrenders();
    // Repo id per entry object, so a legacy row is surrendered only when
    // active_work shows the same repo+branch.
    const repoIdByEntry = new Map<ActiveWorkEntry, number>();
    entries.forEach((entry, index) => {
      const repoId = args.activeWorkRepoIds?.[index];
      if (repoId !== undefined) {
        repoIdByEntry.set(entry, repoId);
      }
    });
    args.setSurrenders([
      () => {
        const shownRepoBranch = new Set<string>();
        const shownBranchOnly = new Set<string>();
        for (const entry of body.active_work ?? []) {
          const repoId = repoIdByEntry.get(entry);
          if (repoId !== undefined) {
            shownRepoBranch.add(`${repoId}\0${entry.branch}`);
          } else {
            shownBranchOnly.add(entry.branch);
          }
        }
        const branchScopesBeforeStep = body.branch_scopes.length;
        body.branch_scopes = body.branch_scopes.filter((row) => {
          const record = row as { branch?: unknown; github_repo_id?: unknown };
          const branch = String(record.branch);
          if (shownBranchOnly.has(branch)) {
            return false;
          }
          return !(
            typeof record.github_repo_id === 'number' &&
            shownRepoBranch.has(`${record.github_repo_id}\0${branch}`)
          );
        });
        // Mark the surrender here, before the caller's fin() check, so
        // the marker's own size is accounted for. When the legacy budget
        // block ran, recompute() re-derives the same marker from the
        // trimmed rows; when it did not, this push is the only marker.
        // add() restores budget_trimmed if the placement is undone.
        if (
          body.branch_scopes.length < branchScopesBeforeStep &&
          !body.budget_trimmed.includes('branch_scopes')
        ) {
          body.budget_trimmed.push('branch_scopes');
        }
      },
      ...baseSurrenders,
    ]);
    const total = entries.length;
    const capShared = (entry: ActiveWorkEntry, cap: number): ActiveWorkEntry => {
      const shared = entry.shared ?? [];
      if (shared.length <= cap) {
        return entry;
      }
      const capped: ActiveWorkEntry = {
        ...entry,
        shared: shared.slice(0, cap),
        shared_omitted: (entry.shared_omitted ?? 0) + shared.length - cap,
      };
      const repoId = repoIdByEntry.get(entry);
      if (repoId !== undefined) {
        repoIdByEntry.set(capped, repoId);
      }
      return capped;
    };
    const place = (rows: ActiveWorkEntry[]): boolean => {
      const prev = body.active_work;
      const prevOmitted = body.active_work_omitted;
      return add(
        () => {
          body.active_work = rows;
          if (rows.length < total) {
            body.active_work_omitted = total - rows.length;
          } else {
            delete body.active_work_omitted;
          }
        },
        () => {
          if (prev) {
            body.active_work = prev;
          } else {
            delete body.active_work;
          }
          if (prevOmitted !== undefined) {
            body.active_work_omitted = prevOmitted;
          } else {
            delete body.active_work_omitted;
          }
        },
        true,
      );
    };
    // Full entries first, then one shared path per entry, before any
    // entry is dropped.
    let placed = place(entries) || place(entries.map((entry) => capShared(entry, 1)));
    if (!placed) {
      // Add smallest first so one oversized claim cannot crowd out the
      // others; the placed rows keep the current display order.
      const small = entries.map((entry) => capShared(entry, 1));
      const bySize = [...small].sort(
        (left, right) => JSON.stringify(left).length - JSON.stringify(right).length,
      );
      const kept = new Set<ActiveWorkEntry>();
      for (const entry of bySize) {
        kept.add(entry);
        if (place(small.filter((row) => kept.has(row)))) {
          placed = true;
        } else {
          kept.delete(entry);
        }
      }
    }
    if (!placed) {
      // Always report the omission count, even when no entry fits.
      add(
        () => {
          body.active_work_omitted = total;
        },
        () => {
          delete body.active_work_omitted;
        },
        true,
      );
    }
    args.setSurrenders(baseSurrenders);
  }

  // 2. active_work_context_only_count
  if (args.contextOnlyCount > 0) {
    add(
      () => {
        body.active_work_context_only_count = args.contextOnlyCount;
      },
      () => {
        delete body.active_work_context_only_count;
      },
      true,
    );
  }

  // 3. related_contexts (sorted unique keys)
  if (args.relatedContextKeys.length > 0) {
    add(
      () => {
        body.related_contexts = [...args.relatedContextKeys];
      },
      () => {
        delete body.related_contexts;
      },
      true,
    );
  }

  // 3b. evidence_by_environment (descriptive per-tier result counts).
  if (args.evidenceByEnvironment && Object.keys(args.evidenceByEnvironment).length > 0) {
    const placed = add(
      () => {
        body.evidence_by_environment = args.evidenceByEnvironment;
      },
      () => {
        delete body.evidence_by_environment;
      },
      true,
    );
    if (!placed && !body.budget_trimmed.includes('evidence_by_environment')) {
      body.budget_trimmed.push('evidence_by_environment');
    }
  }

  // 4-5. Related rules, plain mode only, only when nothing matched.
  // Ids first, then verbatim text while it fits; only the first text
  // row may displace legacy content.
  const relIds = args.relatedTop.map((row) => String(row.id));
  const setIds = (): void => {
    const shown = new Set((body.related_constraints ?? []).map((row) => String(row.id)));
    const rest = relIds.filter((id) => !shown.has(id));
    if (rest.length > 0) {
      body.related_constraint_ids = rest;
    } else {
      delete body.related_constraint_ids;
    }
  };
  const idsOn =
    args.noConstraintMatched &&
    !args.sessionTaskMode &&
    relIds.length > 0 &&
    add(
      setIds,
      () => {
        delete body.related_constraint_ids;
      },
      true,
    );
  if (args.noConstraintMatched && !args.sessionTaskMode) {
    for (const row of args.relatedTop) {
      const prev = body.related_constraints;
      const isFirst = (prev?.length ?? 0) === 0;
      add(
        () => {
          body.related_constraints = [...(prev ?? []), row];
          if (idsOn) {
            setIds();
          }
        },
        () => {
          if (prev) {
            body.related_constraints = prev;
          } else {
            delete body.related_constraints;
          }
          if (idsOn) {
            setIds();
          }
        },
        isFirst,
      );
    }
  }

  // 6. Spare room goes to more glossary definitions.
  args.refill();
  recompute();

  // 7. session_ref (etag only); omitted when the session block itself
  // is present, since it repeats the block's etag.
  if (!args.includeSession) {
    add(
      () => {
        body.session_ref = { etag: args.sessionEtag };
      },
      () => {
        delete body.session_ref;
      },
      true,
    );
  }

  // Session mode: top-5 related text always included outside the task
  // budget, with its size reported separately.
  if (args.sessionTaskMode && args.noConstraintMatched && args.relatedTop.length > 0) {
    body.related_constraints = args.relatedTop.map((row) => ({ ...row }));
    body.related_constraints_tokens = args.approxTokensOf(body.related_constraints);
  }
  recompute();
}
