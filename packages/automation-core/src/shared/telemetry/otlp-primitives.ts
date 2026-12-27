import {
  type AutomationSpanAttributeInput,
  BoundaryParseError,
  FAILURE_CLASSES,
  type HarnessProblemEntry,
  type OtlpKeyValue,
  type OtlpSpanAttributes,
  type OtlpSpanEntry,
  type OtlpSpanRecord,
  ROUTING_ENFORCEMENTS,
  STOP_REASONS,
  type TelemetryPrimitive,
  WORK_TYPES,
} from "#shared/kernel/index.ts";

import { parseTraceparent } from "./trace-context.ts";

const CREDENTIAL_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
export const SECRET_LIKE_PATTERN =
  /^(?:(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])\s+|sk-|gh[pousr]_|github_pat_|glpat-|npm_|hf_|AIza|AKIA|xox[baprs]-|eyJ|[0-9a-fA-F]{40}$|[0-9a-fA-F]{64}$)/u;

export function sanitizeCredentialName(raw: unknown): string {
  if (typeof raw !== "string") {
    return "redacted";
  }
  const trimmed = raw.trim();
  if (
    trimmed === "" ||
    SECRET_LIKE_PATTERN.test(trimmed) ||
    !CREDENTIAL_NAME_PATTERN.test(trimmed)
  ) {
    return "redacted";
  }
  return trimmed;
}

export function sanitizeClosedToken<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  if (typeof raw !== "string") {
    return fallback;
  }
  const trimmed = raw.trim();
  return (allowed as readonly string[]).includes(trimmed) ? (trimmed as T) : fallback;
}

function sanitizeAttributeText(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || SECRET_LIKE_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export function toNonNegativeInt(value: number): number {
  return Math.max(0, Math.trunc(value));
}

type SpanAttributeDraft = Record<string, TelemetryPrimitive>;

function setOptionalText(attrs: SpanAttributeDraft, key: string, value: string | undefined): void {
  if (value !== undefined && value.trim() !== "") {
    attrs[key] = sanitizeAttributeText(value, "unknown");
  }
}

function setOptionalCount(attrs: SpanAttributeDraft, key: string, value: number | undefined): void {
  if (value !== undefined) {
    attrs[key] = toNonNegativeInt(value);
  }
}

function applyHarnessProblemAttributes(
  attrs: SpanAttributeDraft,
  input: AutomationSpanAttributeInput,
  sanitizeHarnessProblems:
    | ((problems: readonly HarnessProblemEntry[] | undefined) => readonly string[] | undefined)
    | undefined,
): void {
  const sanitizedProblems = sanitizeHarnessProblems?.(input.harnessProblems);
  const derivedProblemsCount =
    sanitizeHarnessProblems === undefined
      ? input.harnessProblems !== undefined && input.harnessProblems.length > 0
        ? input.harnessProblems.length
        : undefined
      : sanitizedProblems?.length;
  const explicitProblemsCount =
    input.harnessProblemsCount !== undefined &&
    Number.isFinite(input.harnessProblemsCount) &&
    input.harnessProblemsCount >= 0
      ? Math.trunc(input.harnessProblemsCount)
      : undefined;
  const effectiveProblemsCount =
    explicitProblemsCount === undefined
      ? derivedProblemsCount
      : Math.max(explicitProblemsCount, derivedProblemsCount ?? 0);
  if (effectiveProblemsCount !== undefined) {
    attrs["automation.harness_problems_count"] = effectiveProblemsCount;
  }
  if (sanitizedProblems !== undefined) {
    attrs["automation.harness_problems"] = JSON.stringify(sanitizedProblems);
  }
}

export function buildAutomationSpanAttributes(
  input: AutomationSpanAttributeInput,
  options?: {
    readonly sanitizeHarnessProblems?:
      | ((problems: readonly HarnessProblemEntry[] | undefined) => readonly string[] | undefined)
      | undefined;
  },
): OtlpSpanAttributes {
  const workType = sanitizeClosedToken(input.workType, WORK_TYPES, "coding");
  const enforcement = sanitizeClosedToken(
    input.routingEnforcement,
    ROUTING_ENFORCEMENTS,
    "catalog-enforced",
  );
  const stopReason = sanitizeClosedToken(input.stopReason, STOP_REASONS, "unknown-error");
  const failureClass =
    input.failureClass === undefined
      ? undefined
      : sanitizeClosedToken(input.failureClass, FAILURE_CLASSES, "other");

  const attrs: SpanAttributeDraft = {
    "automation.stage": sanitizeAttributeText(input.stage, "unknown"),
    "automation.harness": input.harness,
    "automation.provider": sanitizeAttributeText(input.provider, "unknown"),
    "automation.work_type": workType,
    ...(input.modelLevel === undefined ? {} : { "automation.capability_tier": input.modelLevel }),
    "automation.routing_enforcement": enforcement,
    "automation.stop_reason": stopReason,
    "automation.status": input.status,
    "automation.turns_used": toNonNegativeInt(input.turnsUsed),
    "automation.duration_ms": toNonNegativeInt(input.durationMs),
    "cicd.pipeline.run.id": sanitizeAttributeText(input.runId, "run-unknown"),
    "gen_ai.system": sanitizeAttributeText(input.genAiSystem ?? input.provider, "unknown"),
    "gen_ai.request.model": sanitizeAttributeText(input.model, "unknown"),
    "gen_ai.usage.input_tokens": toNonNegativeInt(input.inputTokens),
    "gen_ai.usage.output_tokens": toNonNegativeInt(input.outputTokens),
  };

  if (input.maxTurns !== undefined && Number.isFinite(input.maxTurns) && input.maxTurns >= 0) {
    attrs["automation.max_turns"] = Math.trunc(input.maxTurns);
  }
  if (input.costUsd !== undefined && Number.isFinite(input.costUsd) && input.costUsd >= 0) {
    attrs["automation.cost_usd"] = input.costUsd;
  }
  setOptionalText(attrs, "automation.capability", input.capability);
  setOptionalText(attrs, "gen_ai.response.model", input.responseModel);
  if (failureClass !== undefined) {
    attrs["automation.failure_class"] = failureClass;
  }
  if (input.credentialRef !== undefined) {
    attrs["automation.credential_ref"] = sanitizeCredentialName(input.credentialRef);
  }
  setOptionalCount(attrs, "gen_ai.usage.cache_read_input_tokens", input.cacheReadTokens);
  setOptionalCount(attrs, "gen_ai.usage.cache_creation_input_tokens", input.cacheWriteTokens);
  setOptionalCount(attrs, "gen_ai.usage.reasoning_tokens", input.reasoningTokens);
  setOptionalText(attrs, "automation.entity.kind", input.entityKind);
  setOptionalText(attrs, "automation.entity.id", input.entityId);
  setOptionalText(attrs, "automation.repository", input.repository);
  applyHarnessProblemAttributes(attrs, input, options?.sanitizeHarnessProblems);

  return Object.freeze(attrs);
}

function toOtlpAttributeValue(value: TelemetryPrimitive): OtlpKeyValue["value"] {
  if (typeof value === "boolean") {
    return Object.freeze({ boolValue: value });
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? Object.freeze({ intValue: String(value) })
      : Object.freeze({ doubleValue: value });
  }
  return Object.freeze({ stringValue: value });
}

export function toOtlpAttributes(attrs: OtlpSpanAttributes): readonly OtlpKeyValue[] {
  const result: OtlpKeyValue[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith("factory.")) {
      continue;
    }
    result.push(Object.freeze({ key, value: toOtlpAttributeValue(value) }));
  }
  return Object.freeze(result);
}

function mapStatusCode(statusCode: "OK" | "ERROR" | "UNSET"): 0 | 1 | 2 {
  switch (statusCode) {
    case "OK":
      return 1;
    case "ERROR":
      return 2;
    case "UNSET":
      return 0;
  }
}

export function buildOtlpSpanRecord(params: {
  readonly traceparent: string;
  readonly parentSpanId?: string | undefined;
  readonly spanName: string;
  readonly startTimeUnixNano: bigint | string;
  readonly endTimeUnixNano: bigint | string;
  readonly statusCode: "OK" | "ERROR" | "UNSET";
  readonly statusMessage?: string | undefined;
  readonly attributes: OtlpSpanAttributes;
  readonly serviceName?: string | undefined;
  readonly scopeName?: string | undefined;
  readonly version?: string | undefined;
}): OtlpSpanRecord {
  const ctx = parseTraceparent(params.traceparent);
  if (ctx === null) {
    throw new BoundaryParseError(
      "otel-span",
      "traceparent",
      `invalid W3C traceparent "${params.traceparent}"`,
    );
  }
  const span: OtlpSpanEntry = Object.freeze({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    ...(params.parentSpanId === undefined ? {} : { parentSpanId: params.parentSpanId }),
    name: params.spanName,
    kind: 3,
    startTimeUnixNano: String(params.startTimeUnixNano),
    endTimeUnixNano: String(params.endTimeUnixNano),
    attributes: toOtlpAttributes(params.attributes),
    status: Object.freeze({
      code: mapStatusCode(params.statusCode),
      ...(params.statusMessage === undefined ? {} : { message: params.statusMessage }),
    }),
  });

  return Object.freeze({
    resourceSpans: [
      Object.freeze({
        resource: Object.freeze({
          attributes: toOtlpAttributes({
            "service.name": params.serviceName ?? "automation-core",
          }),
        }),
        scopeSpans: [
          Object.freeze({
            scope: Object.freeze({
              name: params.scopeName ?? "automation-core",
              version: params.version ?? "1.0.0",
            }),
            spans: [span] as const,
          }),
        ] as const,
      }),
    ] as const,
  });
}
