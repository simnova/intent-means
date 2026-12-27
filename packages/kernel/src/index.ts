export { buildCapsule, type CapsuleRequest } from './capsule.js';
export type { OperatingMeansEntry } from './capsule-session.js';
export {
  type CoChangeEvaluationResult,
  type CoChangePair,
  type CoChangeWarning,
  evaluateCoChangePairs,
  type ManifestCoChangeWarning,
  validateCoChangePairs,
} from './co-change.js';
export {
  decisionCertifiedPrefixes,
  defaultWinnerId,
  findContender,
  mintContenderIds,
  publicDecision,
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
export {
  type CombinedSectionResult,
  type CombineInsertionsOptions,
  type CombineInsertionsResult,
  type CombineOrder,
  type CombineReason,
  combineDiff3Insertions,
  isSupportedMergeInsertionsPath,
  type ParseDiff3Result,
  type ParsedConflictSection,
  parseDiff3Conflicts,
} from './merge-insertions.js';
export {
  analyzeGoSide,
  type GoSideAnalysis,
  goConflictingNames,
  isGoMergeInsertionsPath,
} from './merge-insertions-go.js';
export {
  combineJsonDiff3Insertions,
  isJsonMergeInsertionsPath,
} from './merge-insertions-json.js';
export {
  buildBatchCommitMessage,
  buildPerBranchCommitMessage,
  type CustomPatternMatcher,
  type IntegrationMode,
  type IntegrationOrder,
  type IntegrationReport,
  type IntegrationStage,
  type ParallelIntegrationConfig,
  type PhaseTimings,
  parseExecutedTestCount,
  type RefResolution,
  type RefStatus,
  summarizeIntegrationReport,
  type TestCountEvidence,
  type TestCountResult,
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
export {
  computeCoChangeWarnings,
  loadRepoManifestFromJson,
  parseRepoManifest,
  type RepoManifest,
  type RepoManifestCoChangePair,
  type RepoManifestIntegration,
  type RepoManifestTest,
  validateRepoManifest,
} from './repo-manifest.js';
export {
  constraintSatisfied,
  evaluateMergeGroupGate,
  evaluateScopeGate,
  filesFingerprintSha256,
  reviewSurfaceSatisfies,
} from './scope-gate.js';
export {
  detectCrossLaneVocabularyDrift,
  type ExtractedVocabulary,
  evaluateSemanticContracts,
  extractVocabularies,
  type LaneFileSnapshot,
  MAX_DRIFT_WARNINGS,
  type SemanticContract,
  type SemanticMismatchMode,
  type SemanticMismatchWarning,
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
  type EvidenceEnvironmentCounts,
  type HardConstraint,
  type IntentSnapshot,
  type Outcome,
  type PrincipalRole,
  type ReviewSurface,
  type WorkflowMode,
} from './types.js';

// Evidence tiers and reachability stay in a detached block so the existing
// export order above is unchanged.

export {
  type AgentAuthSource,
  type AgentDiscoveryReport,
  type AgentProbeDeps,
  assertNoSecretsInReport,
  type CodingAgentId,
  type DiscoveredAgent,
  detectLocalAgents,
} from './agent-discovery.js';
export {
  analyzeReachability,
  EVIDENCE_TIER_RANK,
  type EvidenceSummary,
  type EvidenceTier,
  type EvidenceTierRun,
  extractStaticDependencies,
  isTestOrNonRuntimePath,
  type ReachabilityConfig,
  type ReachabilityFinding,
  type ReachabilityResult,
  summarizeEvidenceTiers,
  type VerificationTierConfig,
} from './evidence-reachability.js';
export {
  type ClaimInput,
  computeCertFingerprintSha256,
  createLanServer,
  createLanTeamClient,
  createLanTeamServer,
  createPinnedFetch,
  createPinnedHttpsAgent,
  decodeCertDerBase64Url,
  encodeCertDerBase64Url,
  ensureLanTlsCertificate,
  type FetchFn,
  isLoopbackHost,
  isPrivateLanHost,
  type LanClaimConflict,
  type LanClaimRecord,
  type LanEvent,
  type LanHeartbeatResult,
  type LanIntentProposal,
  type LanIntentRecord,
  type LanJoinCredentials,
  type LanJoinOptions,
  type LanPairCreateResult,
  type LanPairExchangeResult,
  type LanPollEventsResult,
  type LanProject,
  type LanRequestInit,
  type LanRole,
  type LanTaskRecord,
  LanTeamClient,
  type LanTeamClientJoinResult,
  type LanTeamClientOptions,
  LanTeamError,
  type LanTeamNode,
  LanTeamServer,
  type LanTeamServerHandle,
  type LanTeamServerOptions,
  type LanTimeSource,
  type LanTlsCertificate,
  type LanUpdate,
  normalizeCertFingerprintSha256,
  type PinnedHttpsRequestOptions,
  type PinnedHttpsResponse,
  type PinnedTlsCertificateInput,
  type PublishUpdateInput,
  pinnedFetch,
  pinnedHttpsRequest,
  startLanServer,
  startLanTeamServer,
  type TaskInput,
  type TeamNode,
  type UpdateClaimInput,
  type UpdateTaskInput,
} from './lan-team.js';
export * from './live-sync.js';
