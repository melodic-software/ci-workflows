/**
 * Explicit public API barrel for `@factory/core`.
 * Consumers must import only from this barrel or `./config-resolver`.
 */

export { buildClaudeArgs, createClaudeAdapter } from "./adapters/claude.mjs";
export { createCustomCommandAdapter } from "./adapters/custom-command.mjs";
export {
  resolveAgentAdapter,
  SUPPORTED_PROVIDERS,
} from "./adapters/registry.mjs";
export {
  buildSandboxCommand,
  collectReadOnlyMounts,
  protectGitMounts,
} from "./adapters/sandbox.mjs";
export {
  assertNoOwnedConfigKeys,
  assertSafeSyncOutPath,
  SecurityGuardError,
  scrubCredentials,
} from "./adapters/security.mjs";
export {
  classifyStreamError,
  parseAgentStream,
} from "./adapters/stream-parser.mjs";
export {
  formatVerdictNdjson,
  renderFrontierOutput,
} from "./backends/ndjson.mjs";
export { buildOtlpSpanRecord, buildTraceContext } from "./backends/otel.mjs";
export {
  renderFrontierStepSummary,
  renderStageStepSummary,
  writeStepSummary,
} from "./backends/step-summary.mjs";
export {
  ConfigValidationError,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  loadConfig,
  Rejection,
  resolveGrant,
  validateGrantSpec,
} from "./config-resolver/index.mjs";
export {
  BoundaryParseError,
  normalizeCheckState,
  OWNER_GATE_NAMES,
  parseGitHubPrSnapshot,
  parseReviewDecision,
} from "./frontends/github-reader.mjs";
export {
  createCheckRunIR,
  createPrSnapshotIR,
  createReviewThreadIR,
} from "./ir/pipeline-ir.mjs";
export { err, FAILURE_CLASSES, ok } from "./ir/result.mjs";
export { runPipeline } from "./passes/pipeline.mjs";
export {
  evaluatePrReadiness,
  evaluateStackFrontier,
} from "./passes/policy.mjs";
export {
  assertSoundPrVerdict,
  assertSoundStageReport,
  SoundnessViolationError,
} from "./passes/soundness.mjs";
