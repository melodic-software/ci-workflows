/**
 * Explicit public API barrel for `factory-core`.
 * Imports strictly from `shared/` and each vertical slice's public `index.mjs` barrel.
 */

export {
  GITHUB_PR_COMMITS_REST_CAP,
  GITHUB_PR_FILES_CAP,
  paginatePullCommits,
  paginatePullFiles,
  parseNextLink,
} from "./shared/github-pagination.mjs";
export {
  BoundaryParseError,
  normalizeCheckState,
  OWNER_GATE_NAMES,
  parseGitHubPrSnapshot,
  parseReviewDecision,
} from "./shared/github-reader.mjs";
export {
  createCheckRunIR,
  createPrSnapshotIR,
  createReviewThreadIR,
} from "./shared/ir/pipeline-ir.mjs";
export { err, FAILURE_CLASSES, ok } from "./shared/result.mjs";
export {
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_DELAY_MS,
  isRetryableResponse,
  parseRateLimitDelayMs,
  withBoundedRetry,
} from "./shared/retry.mjs";
export {
  assertNoOwnedConfigKeys,
  assertSafeSyncOutPath,
  buildClaudeArgs,
  buildSandboxCommand,
  classifyStreamError,
  collectReadOnlyMounts,
  createClaudeAdapter,
  createCustomCommandAdapter,
  parseAgentStream,
  protectGitMounts,
  resolveAgentAdapter,
  SecurityGuardError,
  SUPPORTED_PROVIDERS,
  scrubCredentials,
} from "./slices/adapters/index.mjs";
export {
  DEFAULT_PARALLEL_CHECK_IDS,
  evaluateChecksOutcome,
} from "./slices/checks/index.mjs";
export {
  ConfigValidationError,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  loadConfig,
  Rejection,
  resolveGrant,
  validateGrantSpec,
} from "./slices/config/index.mjs";
export {
  DOSSIER_COMMAND_LABELS,
  DOSSIER_DISJOINT_PATHS,
  DOSSIER_EVENT_LABELS,
  evaluateExistingFixPivot,
  planAtomicDossierPush,
  planDossierCompensation,
  planDossierPhases,
  transitionDossierLabels,
} from "./slices/dossier/index.mjs";
export {
  evaluateIntakeAdmission,
  FORBIDDEN_GOVERNANCE_LABELS,
  FORBIDDEN_GOVERNANCE_PREFIXES,
  filterAllowedTriageLabels,
  isForbiddenGovernanceLabel,
} from "./slices/intake/index.mjs";
export {
  appendJsonlRecord,
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  buildTraceContext,
  computeKpiRollup,
  computePercentile,
  deriveTraceContext,
  exportOtlpPayload,
  formatKpiRollupNdjson,
  formatVerdictNdjson,
  isValidTraceparent,
  OtlpEndpointError,
  parseTraceparent,
  readJsonlRecords,
  renderFrontierOutput,
  renderFrontierStepSummary,
  renderKpiRollupMarkdown,
  renderStageStepSummary,
  validateOtlpEndpoint,
  writeStepSummary,
} from "./slices/observability/index.mjs";
export {
  AUTO_MERGE_QUERY,
  assertSoundBotTriage,
  assertSoundPrVerdict,
  assertSoundStageReport,
  buildEnableAutoMergeMutation,
  classifyBotThread,
  classifyDiffFile,
  computeDynamicMaxTurns,
  detectProtectedDomains,
  ENABLE_AUTO_MERGE_MUTATION,
  evaluateAutoMergeEligibility,
  evaluatePrReadiness,
  evaluateStackFrontier,
  MAX_SHARDS,
  MERGE_HOLD_LABELS,
  mergeRawAndNumstat,
  normalizeAutoMergePrNode,
  normalizeReviewedPath,
  PROTECTED_TRIAGE_DOMAINS,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  reducePrPipelineVerdicts,
  runPipeline,
  SHARD_MAX_BYTES,
  SHARD_MAX_FILES,
  SoundnessViolationError,
  scoreMergeRisk,
  selectPathsForPatchFetch,
  shouldSkipSpecVerify,
  splitPatchIntoLineBoundedChunks,
  splitUnifiedDiffByFile,
  TIER1_MAX_BYTES,
  TIER1_MAX_FILES,
  TIER2_MAX_BYTES,
  TIER2_MAX_FILES,
  triageBotThreads,
  truncateUtf8ToBytes,
  utf8ByteLength,
  validateShardReviewOutput,
} from "./slices/pr-pipeline/index.mjs";
export {
  aggregateBufferedFindings,
  DEFAULT_CONWIP_BYPASS_LABELS,
  DEFAULT_CONWIP_HIGH_WATER,
  DEFAULT_CONWIP_LOW_WATER,
  DEFAULT_FINDINGS_BUFFER_THRESHOLD,
  evaluateConwipReplenishment,
  isConwipBypassEligible,
  matchOutOfScopeProposal,
  parseScopeKnowledgeBase,
} from "./slices/sweep/index.mjs";
export { allocateWipSlots } from "./slices/work/index.mjs";
