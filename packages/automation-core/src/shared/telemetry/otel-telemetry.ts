import type {
  AutomationSpanAttributeInput,
  OtlpKeyValue,
  OtlpSpanAttributes,
  OtlpSpanEntry,
  OtlpSpanRecord,
  TelemetryPrimitive,
  TraceContext,
} from "#shared/kernel/index.ts";

import { sanitizeTelemetryHarnessProblems } from "./harness-problems.ts";
import {
  buildAutomationSpanAttributes as buildCoreAutomationSpanAttributes,
  buildOtlpSpanRecord,
  SECRET_LIKE_PATTERN,
  sanitizeClosedToken,
  sanitizeCredentialName,
  toNonNegativeInt,
  toOtlpAttributes,
} from "./otlp-primitives.ts";
import {
  buildTraceContext,
  deriveTraceContext,
  isValidTraceparent,
  parseTraceparent,
} from "./trace-context.ts";

export type {
  AutomationSpanAttributeInput,
  OtlpKeyValue,
  OtlpSpanAttributes,
  OtlpSpanEntry,
  OtlpSpanRecord,
  TelemetryPrimitive,
  TraceContext,
};
export {
  buildOtlpSpanRecord,
  buildTraceContext,
  deriveTraceContext,
  isValidTraceparent,
  parseTraceparent,
  SECRET_LIKE_PATTERN,
  sanitizeClosedToken,
  sanitizeCredentialName,
  toNonNegativeInt,
  toOtlpAttributes,
};

export function buildAutomationSpanAttributes(
  input: AutomationSpanAttributeInput,
): OtlpSpanAttributes {
  return buildCoreAutomationSpanAttributes(input, {
    sanitizeHarnessProblems: sanitizeTelemetryHarnessProblems,
  });
}
