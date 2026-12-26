import type { ActiveWorkEntry } from './capsule-coordination.js';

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
  contextOnlyCount: number;
  relatedContextKeys: string[];
  /** Top-5 related rows without `via`, already in output shape. */
  relatedTop: Array<Record<string, unknown>>;
  noConstraintMatched: boolean;
  sessionTaskMode: boolean;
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
    recompute();
    return false;
  };

  // 1. active_work (branch_scopes may be surrendered only for this field)
  if (args.activeWork.length > 0) {
    const entries = args.activeWork;
    const baseSurrenders = args.getSurrenders();
    args.setSurrenders([
      () => {
        body.branch_scopes = [];
      },
      ...baseSurrenders,
    ]);
    const total = entries.length;
    let placed = false;
    for (let keep = total; keep > 0; keep -= 1) {
      if (
        add(
          () => {
            body.active_work = entries.slice(0, keep);
            if (keep < total) {
              body.active_work_omitted = total - keep;
            } else {
              delete body.active_work_omitted;
            }
          },
          () => {
            delete body.active_work;
            delete body.active_work_omitted;
          },
          true,
        )
      ) {
        placed = true;
        break;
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
