export {
  applyValidatedMutantEdit,
  DEFAULT_MUTATION_EXCLUDES,
  type EffectiveMutationSettings,
  isPathEligibleForMutation,
  type MutantCandidate,
  type MutantValidationContext,
  type MutantValidationResult,
  normalizeRawMutantCandidates,
  type PlannedMutationPartition,
  partitionMutantCandidates,
  resolveEffectiveMutationSettings,
  validateMutantCandidate,
} from "./mutant-planner.ts";
export {
  buildDiffMutationSummaryReport,
  type DiffMutationSummaryReport,
  formatDiffMutationMarkdown,
  type MutantClassification,
  type SurvivingMutantRecord,
} from "./mutant-report.ts";
export {
  buildClassificationChainLink,
  buildGenerationChainLink,
  buildMergedExecutionReceipt,
  buildPartitionExecutionReceipt,
  type ClassificationChainLink,
  type ClassifiedSurvivorDigestInput,
  GENESIS_CHAIN_DIGEST,
  type GenerationChainLink,
  type MergedExecutionReceipt,
  type MutantExecutionStatus,
  type MutantOutcomeRecord,
  type MutationChainVerificationInput,
  type MutationChainVerificationResult,
  type PartitionExecutionReceipt,
} from "./mutation-chain.ts";
export { verifyMutationChain } from "./mutation-chain-verifier.ts";
export {
  type AgentMutantTriageEntry,
  type ClassifiedSurvivorRecord,
  type ClassifiedSurvivorsResult,
  type ClassifySurvivorsInput,
  classifySurvivingMutants,
  type MutationSummaryReportInput,
  normalizeAgentSurvivorTriage,
  renderMutationSummaryReport,
  type SurvivorDisposition,
} from "./survivor-classifier.ts";
