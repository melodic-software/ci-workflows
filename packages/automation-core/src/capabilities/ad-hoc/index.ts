export {
  formatUntrustedIssueArtifactDocument,
  MAX_ARTIFACT_BYTES,
  type ParsedIssueArtifactRef,
  parseIssueArtifactRef,
} from "./ad-hoc-artifacts.ts";
export {
  AD_HOC_CAPABILITY_UPSTREAM_PROMPTS,
  CAPABILITY_INSTRUCTIONS_CONTEXT_PATH,
  CAPABILITY_INSTRUCTIONS_FILENAME,
  getCapabilityUpstreamPromptFiles,
  listRequiredUpstreamPromptFiles,
  type RenderCapabilityInstructionsInput,
  renderCapabilityInstructions,
} from "./ad-hoc-capability-prompts.ts";
export {
  AD_HOC_ALLOWED_EVENTS,
  AD_HOC_CAPABILITIES,
  AD_HOC_MODES,
  type AdHocCapability,
  type AdHocContextEnvelope,
  type AdHocMode,
  type AdHocPrepareDecision,
  type AdHocPrepareInput,
  buildAdHocBranchName,
  DISPATCHED_MAX_OPEN_PRS,
  isAdHocCapability,
  isAdHocMode,
  isAdHocPrMode,
  isValidBaseBranch,
  MAX_TASK_INSTRUCTIONS_CHARS,
  PERF_HILL_CLIMB_MAX_OPEN_PRS,
  parseClosesIssue,
  prepareAdHocContext,
  resolveMaxOpenPrs,
  SCHEDULED_MAX_OPEN_PRS,
  sanitizeTaskInstructions,
} from "./ad-hoc-context.ts";
export {
  MAX_EXCLUDE_PATHS,
  MAX_EXCLUDE_PATTERN_CHARS,
  parseExcludePaths,
} from "./ad-hoc-exclude-paths.ts";
export type { AdHocGaps } from "./ad-hoc-gaps.ts";
export {
  type AdHocNamedIssue,
  findNamedIssues,
  MAX_NAMED_ISSUES,
  NAMED_ISSUES_DIRECTORY,
  type NamedIssueReference,
} from "./ad-hoc-named-issues.ts";
export { isFailedAdHocRun } from "./ad-hoc-outcome.ts";
export {
  extractTouchedPathsFromPatch,
  findExcludedPatchPaths,
  inspectPatchPaths,
  omitExcludedPatchBlocks,
  type ParsedPatchPaths,
  type PatchWithoutExcludedPaths,
} from "./ad-hoc-patch.ts";
export {
  ALLOWED_PREFETCH_HOSTS,
  isAllowedPrefetchContentType,
  isAllowlistedPrefetchUrl,
  MAX_CONTEXT_REPOS,
  MAX_PREFETCH_URLS,
  type PrefetchUrlValidationOptions,
  parseAllowedPrefetchHosts,
  parseContextRepos,
  parsePrefetchUrls,
} from "./ad-hoc-prefetch.ts";
export {
  type AutomationContextManifest,
  buildContextManifest,
  formatUntrustedPrefetchedDocument,
  MAX_PREFETCH_BYTES,
  prefetchFilenameForUrl,
  type StagedContextRepoRecord,
  type StagedPrefetchRecord,
} from "./ad-hoc-prefetch-manifest.ts";
export {
  type RenderAdHocPrBodyInput,
  type RenderAdHocReportInput,
  renderAdHocPrBody,
  renderAdHocReportMarkdown,
} from "./ad-hoc-report.ts";
export {
  type AdHocCheck,
  type AdHocEvaluation,
  type AdHocFinding,
  type AdHocOutcome,
  type AdHocPushStatus,
  type AdHocStructuredOutput,
  type BenchmarkGateEvaluation,
  buildRefusedAdHocResult,
  type EvaluateAdHocResultInput,
  evaluateAdHocResult,
  evaluatePerfBenchmarkGate,
  extractHarnessProblems,
  PERF_HILL_CLIMB_MIN_IMPROVEMENT_PCT,
  PERF_HILL_CLIMB_MIN_SAMPLES,
  PERF_HILL_CLIMB_MIN_SIGMA,
  type PerfBenchmarkMetrics,
} from "./ad-hoc-result.ts";
export {
  type AdHocRunSummaryInput,
  OPEN_PULL_REQUEST,
  renderAdHocRunSummary,
} from "./ad-hoc-run-summary.ts";
export {
  isUpstreamPromptCommit,
  MAX_UPSTREAM_PROMPT_BYTES,
  parseUpstreamPromptLock,
  UPSTREAM_PROMPT_CATALOG,
  UPSTREAM_PROMPT_LOCK_FILENAME,
  UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
  UPSTREAM_PROMPTS_REPOSITORY,
  type UpstreamPromptCatalogEntry,
  type UpstreamPromptLock,
  type UpstreamPromptLockFileEntry,
  type UpstreamPromptSnapshot,
  type UpstreamPromptVerificationOptions,
  type UpstreamPromptVerificationResult,
  verifyUpstreamPromptSnapshots,
} from "./ad-hoc-upstream-lock.ts";
