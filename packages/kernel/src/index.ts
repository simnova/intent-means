export { buildCapsule, type CapsuleRequest } from './capsule.js';
export type { OperatingMeansEntry } from './capsule-session.js';
export {
  type CoChangePair,
  type CoChangeWarning,
  evaluateCoChangePairs,
  validateCoChangePairs,
} from './co-change.js';
export {
  decisionCertifiedPrefixes,
  defaultWinnerId,
  findContender,
  mintContenderIds,
  publicDecision,
  resolveContenderId,
  verdictCertifiedPrefixes,
} from './decision.js';
export {
  type BoundedContext,
  crossedBoundedContexts,
  type GlossaryTerm,
  parseBoundedContextInput,
  parseGlossaryTermInput,
  parseSlug,
  publicBoundedContext,
  publicGlossaryTerm,
} from './domain-model.js';
export { IntentMeansError, isIntentMeansError } from './errors.js';
export { hashToken, randomId, randomToken, safeEqual } from './hash.js';
export { type ImCommand, imErrorReply, parseImCommand, shaPrefixMatches } from './im-commands.js';
export { parseAdvisoryList, parseConstraints, parseOutcomes } from './intent.js';
export { combineDiff3Insertions, parseDiff3Conflicts } from './merge-insertions.js';
export {
  buildBatchCommitMessage,
  buildPerBranchCommitMessage,
  parseExecutedTestCount,
  summarizeIntegrationReport,
  validateIntegrationConfig,
} from './parallel-integrate.js';
export { type PathTreeLookup, pathTreeSha } from './path-tree-sha.js';
export {
  anyPathMatches,
  filterRepoPrefixes,
  normalizePrefix,
  pathCoveredByPrefixes,
  pathGroupFor,
  prefixesOverlap,
} from './paths.js';
export { validateProfile } from './profile.js';
export { computeCoChangeWarnings, loadRepoManifestFromJson } from './repo-manifest.js';
export {
  constraintSatisfied,
  evaluateMergeGroupGate,
  evaluateScopeGate,
  filesFingerprintSha256,
  reviewSurfaceSatisfies,
  verdictMeetsReviewSurface,
} from './scope-gate.js';
export {
  detectCrossLaneVocabularyDrift,
  evaluateSemanticContracts,
  extractVocabularies,
} from './semantic-mismatch.js';
export { INTENTMEANS_SKILL_MD } from './skill.js';
export {
  type ChangedFile,
  type CloserScope,
  DEFAULT_PROFILE,
  type DecisionBudget,
  type DecisionContender,
  type DecisionRecord,
  type DecisionStatus,
  type DecisionTrigger,
  type DecisionVerdict,
  type DomainProfile,
  ENVIRONMENT_TIERS,
  type EnvironmentTier,
  type EvidenceByEnvironment,
  type HardConstraint,
  type IntentSnapshot,
  type Outcome,
  type PrincipalRole,
  type ReviewSurface,
  type WorkflowMode,
} from './types.js';

// Evidence tiers and reachability stay in a detached block so the existing
// export order above is unchanged.

export { assertNoSecretsInReport, detectLocalAgents } from './agent-discovery.js';
export { analyzeReachability, summarizeEvidenceTiers } from './evidence-reachability.js';
export { createHeartbeatLoop, runHeartbeatTick } from './lan-heartbeat.js';
export {
  computeCertFingerprintSha256,
  computeLanModelProvenance,
  countLanModelTables,
  createLanTeamServer,
  createPgliteLanModelStore,
  DEFAULT_LAN_MODEL_MAP,
  decodeCertDerBase64Url,
  encodeCertDerBase64Url,
  extractGithubPullRequestUrls,
  LanTeamClient,
  normalizeCertFingerprintSha256,
  normalizeGithubPullRequestUrl,
  parseLanModelMap,
  parseLanModelMapFlag,
  pinnedFetch,
} from './lan-team.js';
export { claimLane, getSyncStatus, pollSync, publishBroadcast, releaseLane } from './live-sync.js';
export {
  acquireQuiesce,
  readMachineCapacitySnapshot,
  readMachineCoordinatorStatus,
  runCommandWithMachineSlot,
  withMachineSlot,
  withQuiesce,
} from './machine-coordinator.js';
export {
  addPersistentProtectedPaths,
  cleanupManagedWorktrees,
  readPersistentProtectedPaths,
  removePersistentProtectedPaths,
} from './worktree-cleanup.js';
