import {
  constraintSatisfied,
  type DecisionContender,
  type DecisionRecord,
  type DomainProfile,
  filterRepoPrefixes,
  type HardConstraint,
  type IntentSnapshot,
  pathTreeSha,
  reviewSurfaceSatisfies,
  verdictMeetsReviewSurface,
} from '@intentmeans/kernel';
import { asNumber, asNumberOrNull, asString, asStringOrNull } from './json.js';
import { isLegacyNullReviewSurface } from './review-surface.js';
import { pathLookupFor, type Runtime } from './runtime.js';

type Row = Record<string, unknown>;

type ContenderProof = {
  currentHeadSha: string | null;
  // Passing human verdict valid at the contender's current head, if any.
  proof: Row | null;
  // Newest human verdict to display, whatever its result or head.
  humanVerdict: Row | null;
  // Set only when the contender can be settled: the SHA its proof covers.
  verifiedHeadSha: string | null;
};

type HeadCheck = {
  headSha: string | null;
  // GitHub could not answer, so "not satisfied here" is not established.
  unknown: boolean;
  constraintsSatisfied: boolean;
  constraintProofs: Row[];
  directVerdict: Row | null;
};

type ProofInput = {
  runtime: Runtime;
  profile: DomainProfile;
  intent: IntentSnapshot;
  repos: Row[];
  openPrs: Row[];
  // Every evidence row of the project, newest first.
  evidence: Row[];
  legacyCutoff: number | null;
};

const isPass = (row: Row): boolean => asString(row.result) === 'pass';

function kernelEvidence(row: Row, legacyCutoff: number | null) {
  return {
    target_type: asString(row.target_type),
    target_id: asString(row.target_id),
    definition_sha256: asStringOrNull(row.definition_sha256),
    github_repo_id: asNumberOrNull(row.github_repo_id),
    head_sha: asStringOrNull(row.head_sha),
    watch_tree_sha: asStringOrNull(row.watch_tree_sha),
    tier: asString(row.tier),
    kind: asString(row.kind),
    result: asString(row.result),
    seq: asNumber(row.seq),
    review_surface: asStringOrNull(row.review_surface),
    review_surface_legacy: isLegacyNullReviewSurface(row.at, legacyCutoff),
  };
}

// Decides which contender of a Decision holds human proof at its own current
// head. Constraint proof uses the same kernel rule (constraintSatisfied) as
// the Scope Gate and select_winner. Any failed lookup leaves it unproven.
export function createSettlementProver(input: ProofInput) {
  const { runtime, profile, intent, repos, openPrs, legacyCutoff } = input;
  const verdicts = input.evidence.filter(
    (row) => asString(row.tier) === 'real_surface_verdict' && asString(row.result) !== 'info',
  );
  const heads = new Map<string, Promise<string | null>>();

  const repoFor = (githubRepoId: number): Row | undefined =>
    repos.find((row) => asNumber(row.github_repo_id) === githubRepoId);

  function currentHead(contender: DecisionContender, repo: Row): Promise<string | null> {
    // A fork PR can reuse a branch name, so only same-repo heads count.
    const pr = openPrs.find(
      (row) =>
        asNumber(row.github_repo_id) === contender.github_repo_id &&
        asNumber(row.head_repo_id) === contender.github_repo_id &&
        asString(row.head_branch) === contender.ref,
    );
    if (pr) {
      return Promise.resolve(asString(pr.head_sha));
    }
    const key = `${contender.github_repo_id}:${contender.ref}`;
    const cached = heads.get(key);
    if (cached) {
      return cached;
    }
    const resolved = runtime.github.resolveRef(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      contender.ref,
    );
    heads.set(key, resolved);
    return resolved;
  }

  async function checkAtHead(
    decision: DecisionRecord,
    constraints: Array<HardConstraint | undefined>,
    contender: DecisionContender,
  ): Promise<HeadCheck> {
    const result: HeadCheck = {
      headSha: null,
      unknown: false,
      constraintsSatisfied: false,
      constraintProofs: [],
      directVerdict: null,
    };
    const repoId = contender.github_repo_id;
    const repo = repoFor(repoId);
    if (!repo) {
      return result;
    }
    try {
      const headSha = await currentHead(contender, repo);
      result.headSha = headSha;
      if (!headSha) {
        return result;
      }
      const known = constraints.filter((item): item is HardConstraint => item !== undefined);
      const lookup = pathLookupFor(
        runtime.github,
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
      );
      const outcomeSurface = intent.outcomes.find(
        (item) => item.id === decision.outcome_id,
      )?.requires_review_surface;
      const meetsOutcomeSurface = (row: Row): boolean =>
        verdictMeetsReviewSurface(
          asString(row.result),
          outcomeSurface,
          asStringOrNull(row.review_surface),
          {
            legacyNull: isLegacyNullReviewSurface(row.at, legacyCutoff),
          },
        );

      const watchTreeShaByConstraint: Record<string, string> = {};
      for (const constraint of known) {
        if (constraint.watch_paths.length > 0) {
          const tree = await pathTreeSha(repoId, headSha, constraint.watch_paths, lookup);
          watchTreeShaByConstraint[constraint.id] = tree.sha;
        }
      }
      const eligible = verdicts.filter(meetsOutcomeSurface);
      const satisfiedBy = (constraint: HardConstraint, rows: Row[]): boolean =>
        constraintSatisfied(constraint, {
          profile,
          evidence: rows.map((row) => kernelEvidence(row, legacyCutoff)),
          githubRepoId: repoId,
          watchTreeShaByConstraint,
        });
      const constraintsSatisfied =
        known.length === constraints.length && known.every((item) => satisfiedBy(item, eligible));
      if (constraintsSatisfied) {
        // Surface-null constraints are advisory: satisfied, but with no verdict.
        result.constraintProofs = known
          .filter((constraint) => constraint.surface !== null)
          .map((constraint) => eligible.find((row) => satisfiedBy(constraint, [row])))
          .filter((row): row is Row => row !== undefined);
      }

      const watchPaths = known.flatMap((constraint) => constraint.watch_paths);
      const tree =
        filterRepoPrefixes(watchPaths, repoId).length > 0
          ? await pathTreeSha(repoId, headSha, watchPaths, lookup)
          : null;
      const validAtHead = (row: Row): boolean =>
        asNumberOrNull(row.github_repo_id) === repoId &&
        // With nothing watched in this repo the tree hash says nothing about
        // the commit, so the verdict must name the head itself.
        (tree && !tree.allMissing
          ? asStringOrNull(row.watch_tree_sha) === tree.sha
          : asStringOrNull(row.head_sha) === headSha);
      const meetsEverySurface = (row: Row): boolean =>
        meetsOutcomeSurface(row) &&
        known.every((constraint) =>
          reviewSurfaceSatisfies(
            constraint.requires_review_surface,
            asStringOrNull(row.review_surface),
            { legacyNull: isLegacyNullReviewSurface(row.at, legacyCutoff) },
          ),
        );
      result.directVerdict =
        verdicts.find(
          (row) =>
            asString(row.target_type) === 'contender' &&
            asString(row.target_id) === contender.id &&
            validAtHead(row) &&
            // A pass on the wrong surface proves nothing; a fail always counts.
            (!isPass(row) || meetsEverySurface(row)),
        ) ?? null;
      result.constraintsSatisfied = constraintsSatisfied;
    } catch {
      return { ...result, unknown: true, constraintsSatisfied: false, directVerdict: null };
    }
    return result;
  }

  return async function proveContenders(decision: DecisionRecord): Promise<ContenderProof[]> {
    const ownVerdicts = decision.contenders.map((contender) =>
      verdicts.filter(
        (row) =>
          asString(row.target_type) === 'contender' && asString(row.target_id) === contender.id,
      ),
    );
    const hasVerdict =
      ownVerdicts.some((rows) => rows.length > 0) ||
      verdicts.some(
        (row) =>
          asString(row.target_type) === 'constraint' &&
          decision.constraint_ids.includes(asString(row.target_id)),
      );
    if (!hasVerdict) {
      // Nothing to verify: skip the GitHub lookups. Exception: a certified
      // Decision's winner (selected via select_winner, which stores evidence as
      // target_type 'decision') still needs its current head so the console can
      // show when the branch moved.
      const winnerId =
        decision.status === 'certified' ? (decision.verdict?.winner_id ?? null) : null;
      return Promise.all(
        decision.contenders.map(async (contender) => {
          if (!winnerId || contender.id !== winnerId) {
            return {
              currentHeadSha: null,
              proof: null,
              humanVerdict: null,
              verifiedHeadSha: null,
            };
          }
          const repo = repoFor(contender.github_repo_id);
          if (!repo) {
            return {
              currentHeadSha: null,
              proof: null,
              humanVerdict: null,
              verifiedHeadSha: null,
            };
          }
          try {
            const currentHeadSha = await currentHead(contender, repo);
            return {
              currentHeadSha,
              proof: null,
              humanVerdict: null,
              verifiedHeadSha: null,
            };
          } catch {
            return {
              currentHeadSha: null,
              proof: null,
              humanVerdict: null,
              verifiedHeadSha: null,
            };
          }
        }),
      );
    }

    const invalidatedByDecisionTweak = (proof: Row, currentHeadSha: string | null): boolean => {
      const proofSeq = asNumber(proof.seq);
      const proofHead = asStringOrNull(proof.head_sha);
      const proofRepoId = asNumberOrNull(proof.github_repo_id);
      if (proofRepoId === null) return false;
      return verdicts.some((row) => {
        if (asString(row.target_type) !== 'decision') return false;
        if (asString(row.target_id) !== decision.id) return false;
        const result = asString(row.result);
        if (result !== 'partial' && result !== 'fail') return false;
        if (asNumber(row.seq) <= proofSeq) return false;
        if (asNumberOrNull(row.github_repo_id) !== proofRepoId) return false;
        const tweakHead = asStringOrNull(row.head_sha);
        if (!tweakHead) return false;
        const tweakHeadLower = tweakHead.toLowerCase();
        return (
          (proofHead !== null && tweakHeadLower === proofHead.toLowerCase()) ||
          (currentHeadSha !== null && tweakHeadLower === currentHeadSha.toLowerCase())
        );
      });
    };

    const constraints = decision.constraint_ids.map((id) =>
      intent.constraints.find((item) => item.id === id),
    );
    const checks = await Promise.all(
      decision.contenders.map((contender) => checkAtHead(decision, constraints, contender)),
    );
    return checks.map((check, index) => {
      const newestOwn = ownVerdicts[index]?.[0] ?? null;
      let proof: Row | null = null;
      let verifiedHeadSha: string | null = null;
      if (check.directVerdict) {
        if (isPass(check.directVerdict)) {
          proof = check.directVerdict;
          verifiedHeadSha = check.constraintsSatisfied ? asStringOrNull(proof.head_sha) : null;
        }
      } else if (check.constraintsSatisfied) {
        // A constraint verdict names a commit, not a contender. It identifies
        // this contender only when no other contender could claim it too.
        const exclusive = checks.every(
          (other, otherIndex) =>
            otherIndex === index || !(other.unknown || other.constraintsSatisfied),
        );
        const pinned = check.constraintProofs.filter((row) => asStringOrNull(row.head_sha));
        if (exclusive && pinned[0]) {
          proof = pinned[0];
          // Verdicts struck at different commits only meet at the current
          // head, where every watch tree was just checked.
          verifiedHeadSha =
            new Set(pinned.map((row) => asString(row.head_sha))).size === 1
              ? asString(proof.head_sha)
              : check.headSha;
        }
      }
      if (proof && invalidatedByDecisionTweak(proof, check.headSha)) {
        proof = null;
        verifiedHeadSha = null;
      }
      return {
        currentHeadSha: check.headSha,
        proof,
        humanVerdict: proof ?? newestOwn,
        verifiedHeadSha,
      };
    });
  };
}
