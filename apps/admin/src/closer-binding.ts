import type { ConsoleState } from './api';

// Binds a Closer review to one open PR, one commit and the constraints that PR touches.
//
// Recording rule: one verdict may cover several constraints, but only the ones the closer
// ticks. Each is written as its own evidence row and keeps its own outcome. Writes are
// independent: one failure does not undo or hide the others, only the failed ones are
// retried, and a moved head stops everything not yet written.

export type PullRequestView = ConsoleState['pull_requests'][number];
export type TriggeredConstraint = PullRequestView['triggered_constraints'][number];
type Receipt = ConsoleState['receipts'][number];

type VerdictOutcome = 'pass' | 'tweak' | 'fail';

export type ConstraintWrite =
  | { status: 'writing' }
  | { status: 'failed'; message: string }
  | { status: 'recorded'; receipt: ReceiptView };

export type ReceiptView = {
  evidenceId: string | null;
  result: string | null;
  summary: string | null;
  reviewSurface: string | null;
  environmentTier: string | null;
  headSha: string | null;
};

export type CloserDraft = {
  // PR plus reviewed SHA: a draft for one PR or commit is never shown for another.
  key: string;
  // Replaced on every edit, so writes made for an earlier verdict cannot attach to a new one.
  verdict: {
    outcome: VerdictOutcome | null;
    notes: string;
    kinds: Record<string, string>;
  };
  ticked: string[];
  writes: Record<string, ConstraintWrite>;
};

export const MIN_NOTES = 8;

export function draftFor(draft: CloserDraft | null, key: string): CloserDraft {
  return draft?.key === key
    ? draft
    : { key, verdict: { outcome: null, notes: '', kinds: {} }, ticked: [], writes: {} };
}

export function editVerdict(
  draft: CloserDraft,
  change: Partial<CloserDraft['verdict']>,
): CloserDraft {
  return { ...draft, verdict: { ...draft.verdict, ...change }, writes: {} };
}

export function pullRequestSearch(pr: PullRequestView): string {
  return `?${new URLSearchParams({ repo: String(pr.github_repo_id), pr: String(pr.pr_number) })}`;
}

export function pullRequestRepoLabel(
  pr: Pick<PullRequestView, 'repo_full_name' | 'github_repo_id'>,
): string {
  const name = pr.repo_full_name?.trim();
  return name ? name : `GitHub repository ${pr.github_repo_id}`;
}

// An explicit selection never falls back to another PR. Without one, only a sole open PR
// is unambiguous enough to select.
export function selectPullRequest(
  state: ConsoleState | null,
  search: string,
): PullRequestView | null {
  const params = new URLSearchParams(search);
  const open = state?.pull_requests ?? [];
  if (params.has('repo') || params.has('pr')) {
    const repos = params.getAll('repo');
    const prs = params.getAll('pr');
    if (repos.length !== 1 || prs.length !== 1) return null;
    const repo = repos[0];
    const prNumber = prs[0];
    return (
      open.find((pr) => String(pr.github_repo_id) === repo && String(pr.pr_number) === prNumber) ??
      null
    );
  }
  return open.length === 1 ? (open[0] ?? null) : null;
}

// The local dogfood fixture behind POST /api/dev/stale-head moves exactly this demo
// PR's head; the API route keeps that target fixed. The confirm-screen control is
// bound to the same target so it never offers, and never asks, to move a head the
// fixture cannot move.
const STALE_HEAD_FIXTURE_REPO_ID = 1230462619;
const STALE_HEAD_FIXTURE_PR_NUMBER = 13;

// True only in dogfood mode for the one PR the stale-head fixture actually updates:
// never for a missing selection, another repo with the same PR number, or another PR.
export function isStaleHeadFixtureTarget(
  dogfood: boolean,
  pr: PullRequestView | null,
): pr is PullRequestView {
  return (
    dogfood &&
    pr !== null &&
    pr.github_repo_id === STALE_HEAD_FIXTURE_REPO_ID &&
    pr.pr_number === STALE_HEAD_FIXTURE_PR_NUMBER
  );
}

const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

function pinStorageKey(projectId: string, pr: PullRequestView): string {
  return `im-reviewed-sha:${projectId}:${pr.github_repo_id}:${pr.pr_number}`;
}

export type ReviewedHead = {
  pinned: string;
  current: string;
  stale: boolean;
  // Non-null when browser storage could not be read for this PR's pin.
  // The pin is unknown in that case, so nothing is recorded until storage works.
  storageError: string | null;
  // True when the pinned SHA was read back from storage (already confirmed).
  persisted: boolean;
};

function storageErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return 'browser storage is unavailable';
}

// Only a well-formed commit SHA is stored or trusted from browser storage.
// If the stored pin cannot be read, the review is blocked rather than silently
// falling back to the current head (which could advance a stale pin).
export function reviewedHead(projectId: string, pr: PullRequestView): ReviewedHead {
  const current = SHA_PATTERN.test(pr.head_sha) ? pr.head_sha : '';
  let stored = '';
  try {
    stored = sessionStorage.getItem(pinStorageKey(projectId, pr)) ?? '';
  } catch (err) {
    return {
      pinned: '',
      current,
      stale: false,
      storageError: `Could not read the reviewed-commit pin: ${storageErrorMessage(err)}.`,
      persisted: false,
    };
  }
  if (SHA_PATTERN.test(stored)) {
    return {
      pinned: stored,
      current,
      stale: stored !== current,
      storageError: null,
      persisted: true,
    };
  }
  return { pinned: current, current, stale: false, storageError: null, persisted: false };
}

// Persists the reviewed SHA. Returns true only when a valid SHA was confirmed in
// storage; false when storage rejected the write or the SHA was invalid.
export function pinReviewedHead(projectId: string, pr: PullRequestView, sha: string): boolean {
  if (!SHA_PATTERN.test(sha)) return false;
  try {
    sessionStorage.setItem(pinStorageKey(projectId, pr), sha);
    return true;
  } catch {
    return false;
  }
}

export function touchedConstraints(pr: PullRequestView | null): TriggeredConstraint[] {
  return pr?.triggered_constraints.filter((constraint) => constraint.touched) ?? [];
}

// Why the viewer cannot record a verdict on this constraint, or null when they can.
// Mirrors the engine's record_evidence checks, which stay authoritative.
export function closeBlocker(
  viewer: ConsoleState['viewer'],
  constraint: TriggeredConstraint,
): string | null {
  if (viewer.role !== 'owner') {
    const scope = viewer.role === 'delegated_closer' ? viewer.closer_scope : null;
    if (
      !scope?.constraint_ids.includes(constraint.id) ||
      (constraint.surface !== null && !scope.surfaces.includes(constraint.surface))
    ) {
      return 'NOT YOURS TO CLOSE · outside your closer scope';
    }
  }
  if (constraint.surface === null || constraint.accepted_kinds.length === 0) {
    return 'ADVISORY · no review surface accepts a verdict for this constraint';
  }
  return null;
}

// A sole accepted kind needs no choice; otherwise the closer must name one.
export function evidenceKind(
  constraint: TriggeredConstraint,
  kinds: Record<string, string>,
): string | null {
  if (constraint.accepted_kinds.length === 1) {
    return constraint.accepted_kinds[0] ?? null;
  }
  const chosen = kinds[constraint.id];
  return chosen && constraint.accepted_kinds.includes(chosen) ? chosen : null;
}

// A constraint without watched paths is project-wide: the engine rejects a repo or SHA on it.
export function isProjectWide(constraint: TriggeredConstraint): boolean {
  return constraint.watch_paths.length === 0;
}

// Receipts arrive newest first, so the first match is the verdict that stands.
export function storedReceipt(
  receipts: Receipt[],
  pr: PullRequestView,
  constraint: TriggeredConstraint,
  sha: string,
): ReceiptView | null {
  const projectWide = isProjectWide(constraint);
  const row = receipts.find(
    (item) =>
      item.target_type === 'constraint' &&
      item.target_id === constraint.id &&
      item.definition_sha256 === constraint.definition_sha256 &&
      item.result !== 'info' &&
      item.head_sha === (projectWide ? null : sha) &&
      item.github_repo_id === (projectWide ? null : pr.github_repo_id),
  );
  return row
    ? {
        evidenceId: row.id,
        result: row.result,
        summary: row.summary,
        reviewSurface: row.review_surface ?? null,
        environmentTier: row.environment_tier ?? null,
        headSha: row.head_sha,
      }
    : null;
}

export function meetsRequiredSurface(
  constraint: TriggeredConstraint,
  reviewSurface: string | null,
): boolean {
  return (
    !constraint.requires_review_surface || constraint.requires_review_surface === reviewSurface
  );
}
