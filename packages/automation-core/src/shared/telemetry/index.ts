export { appendJsonlRecord } from "#shared/runtime/index.ts";

export { deduplicateHarnessProblems } from "./harness-problem-dedupe.ts";
export { fingerprintHarnessProblem } from "./harness-problem-fingerprint.ts";
export { harnessProblemTexts } from "./harness-problem-texts.ts";
export {
  formatHarnessProblemText,
  HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
  type HarnessProblemInput,
  isHarnessProblemInput,
  MAX_ENVIRONMENT_PROBLEM_CHARS,
  MAX_TELEMETRY_HARNESS_PROBLEM_LEN,
  MAX_TELEMETRY_HARNESS_PROBLEMS,
  parseHarnessProblemJsonlLine,
  readHarnessProblemsJsonlFile,
  sanitizeHarnessProblemLine,
  sanitizeHarnessProblems,
  sanitizeHarnessProblemV1,
  sanitizeTelemetryHarnessProblems,
} from "./harness-problems.ts";
export {
  appendLifecycleEventJsonl,
  type BuildLifecycleEventInput,
  buildLifecycleEvent,
  formatLifecycleEventJsonl,
} from "./lifecycle-event.ts";
export {
  type AutomationSpanAttributeInput,
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  buildTraceContext,
  deriveTraceContext,
  isValidTraceparent,
  type OtlpKeyValue,
  type OtlpSpanAttributes,
  type OtlpSpanEntry,
  type OtlpSpanRecord,
  parseTraceparent,
  SECRET_LIKE_PATTERN,
  sanitizeClosedToken,
  sanitizeCredentialName,
  type TelemetryPrimitive,
  type TraceContext,
  toOtlpAttributes,
} from "./otel-telemetry.ts";
export {
  type ExportOtlpOptions,
  exportOtlpPayload,
  OtlpEndpointError,
  type OtlpLookupAddress,
  type OtlpLookupFn,
  resolveAndValidateOtlpEndpoint,
  type ValidateOtlpEndpointOptions,
  validateOtlpEndpoint,
} from "./otlp-exporter.ts";
export {
  type BuildRunResultInput,
  buildRunResult,
  resolveCostAttribution,
} from "./run-result.ts";
export { sha256Hex } from "./sha256-pure.ts";
