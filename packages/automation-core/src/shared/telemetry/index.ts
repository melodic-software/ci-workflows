export { appendJsonlRecord } from "#shared/runtime/index.ts";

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
  sanitizeHarnessProblems,
} from "./run-result.ts";
export { sha256Hex } from "./sha256.ts";
