/**
 * Pure W3C traceparent derivation, `automation.*` / `cicd.*` / `gen_ai.*` span attribute building,
 * secret-name sanitization, and OTLP JSON span record construction matching `schemas/v1/otel-span.schema.json`.
 */

import {
  type CapabilityTier,
  FAILURE_CLASSES,
  type FailureClass,
  type HarnessId,
  type ProviderId,
  ROUTING_ENFORCEMENTS,
  type RoutingEnforcement,
  STOP_REASONS,
  type StopReason,
  WORK_TYPES,
  type WorkType,
} from "#shared/kernel/index.ts";
import { sha256Hex } from "./sha256.ts";

const TRACEPARENT_PATTERN =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const CREDENTIAL_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
const SECRET_LIKE_PATTERN =
  /^(?:Bearer\s+|Basic\s+|sk-|gh[pousr]_|github_pat_|AIza|AKIA|[0-9a-f]{64}$)/iu;

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
  readonly traceparent: string;
}

export interface AutomationSpanAttributeInput {
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly harness: HarnessId;
  readonly provider: ProviderId | string;
  readonly workType: WorkType;
  readonly capabilityTier: CapabilityTier;
  readonly routingEnforcement: RoutingEnforcement;
  readonly stopReason: StopReason;
  readonly status: "pass" | "fail" | "skip" | "hold" | "error" | "cancelled";
  readonly failureClass?: FailureClass | undefined;
  readonly credentialRef?: string | undefined;
  readonly runId: string;
  readonly model: string;
  readonly genAiSystem?: string | undefined;
  readonly turnsUsed: number;
  readonly maxTurns?: number | undefined;
  readonly durationMs: number;
  readonly costUsd?: number | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

export type TelemetryPrimitive = string | number | boolean;

export type OtlpSpanAttributes = Readonly<Record<string, TelemetryPrimitive>>;

export interface OtlpKeyValue {
  readonly key: string;
  readonly value:
    | { readonly stringValue: string }
    | { readonly intValue: string }
    | { readonly doubleValue: number }
    | { readonly boolValue: boolean };
}

export interface OtlpSpanEntry {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly name: string;
  readonly kind: 0 | 1 | 2 | 3 | 4 | 5;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpKeyValue[];
  readonly status: {
    readonly code: 0 | 1 | 2;
    readonly message?: string | undefined;
  };
}

export interface OtlpSpanRecord {
  readonly resourceSpans: readonly [
    {
      readonly resource: {
        readonly attributes: readonly OtlpKeyValue[];
      };
      readonly scopeSpans: readonly [
        {
          readonly scope: {
            readonly name: "automation-core";
            readonly version: string;
          };
          readonly spans: readonly [OtlpSpanEntry];
        },
      ];
    },
  ];
}

/** Parses a lowercase W3C `traceparent` header into components, returning `null` if invalid. */
export function parseTraceparent(raw: unknown): TraceContext | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  const match = TRACEPARENT_PATTERN.exec(normalized);
  if (match === null) {
    return null;
  }
  const version = match[1] ?? "";
  const traceId = match[2] ?? "";
  const spanId = match[3] ?? "";
  const traceFlags = match[4] ?? "";
  if (version === "ff" || /^0{32}$/u.test(traceId) || /^0{16}$/u.test(spanId)) {
    return null;
  }
  return Object.freeze({
    traceId,
    spanId,
    traceFlags,
    traceparent: `${version}-${traceId}-${spanId}-${traceFlags}`,
  });
}

/** Type guard verifying that a value is a valid W3C `traceparent` string. */
export function isValidTraceparent(raw: unknown): raw is string {
  return parseTraceparent(raw) !== null;
}

/** Derives a deterministic non-zero W3C trace context from an incoming `traceparent` or run seed. */
export function deriveTraceContext(seed?: {
  readonly traceparent?: string | undefined;
  readonly runId?: string | undefined;
  readonly runAttempt?: number | undefined;
  readonly stage?: string | undefined;
}): TraceContext {
  const existing = parseTraceparent(seed?.traceparent);
  if (existing !== null) {
    return existing;
  }
  const runId = seed?.runId?.trim() || "automation-run";
  const attempt = String(seed?.runAttempt ?? 1);
  const stage = seed?.stage?.trim() || "execution";
  const digest = sha256Hex(`${runId}:${attempt}:${stage}`);
  const traceId = digest.slice(0, 32);
  const spanId = digest.slice(32, 48);
  const traceFlags = "01";
  return Object.freeze({
    traceId,
    spanId,
    traceFlags,
    traceparent: `00-${traceId}-${spanId}-${traceFlags}`,
  });
}

/** Alias helper returning trace context from an optional run ID, attempt, and stage. */
export function buildTraceContext(params: {
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly stage?: string | undefined;
}): TraceContext {
  return deriveTraceContext(params);
}

/** Sanitizes a secret/env-var reference name, stripping any token-shaped or non-identifier values. */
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

/** Enforces a closed enum token set, returning `fallback` when untrusted input does not match. */
export function sanitizeClosedToken<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  if (typeof raw !== "string") {
    return fallback;
  }
  const trimmed = raw.trim();
  return (allowed as readonly string[]).includes(trimmed)
    ? (trimmed as T)
    : fallback;
}

function sanitizeAttributeText(raw: string, fallback = "redacted"): string {
  const trimmed = raw.trim();
  if (trimmed === "" || SECRET_LIKE_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/** Builds clean `automation.*`, `cicd.*`, and `gen_ai.*` OTLP span attributes with zero `factory.*` keys. */
export function buildAutomationSpanAttributes(
  input: AutomationSpanAttributeInput,
): OtlpSpanAttributes {
  const workType = sanitizeClosedToken(input.workType, WORK_TYPES, "coding");
  const enforcement = sanitizeClosedToken(
    input.routingEnforcement,
    ROUTING_ENFORCEMENTS,
    "catalog-enforced",
  );
  const stopReason = sanitizeClosedToken(
    input.stopReason,
    STOP_REASONS,
    "unknown-error",
  );
  const failureClass =
    input.failureClass !== undefined
      ? sanitizeClosedToken(input.failureClass, FAILURE_CLASSES, "other")
      : undefined;

  const attrs: Record<string, TelemetryPrimitive> = {
    "automation.stage": sanitizeAttributeText(input.stage, "unknown"),
    "automation.harness": input.harness,
    "automation.provider": sanitizeAttributeText(input.provider, "unknown"),
    "automation.work_type": workType,
    "automation.capability_tier": input.capabilityTier,
    "automation.routing_enforcement": enforcement,
    "automation.stop_reason": stopReason,
    "automation.status": input.status,
    "automation.turns_used": Math.max(0, Math.trunc(input.turnsUsed)),
    "automation.duration_ms": Math.max(0, Math.trunc(input.durationMs)),
    "cicd.pipeline.run.id": sanitizeAttributeText(input.runId, "run-unknown"),
    "gen_ai.system": sanitizeAttributeText(
      input.genAiSystem ?? input.provider,
      "unknown",
    ),
    "gen_ai.request.model": sanitizeAttributeText(input.model, "unknown"),
    "gen_ai.usage.input_tokens": Math.max(0, Math.trunc(input.inputTokens)),
    "gen_ai.usage.output_tokens": Math.max(0, Math.trunc(input.outputTokens)),
  };

  if (
    input.maxTurns !== undefined &&
    Number.isFinite(input.maxTurns) &&
    input.maxTurns >= 0
  ) {
    attrs["automation.max_turns"] = Math.trunc(input.maxTurns);
  }
  if (
    input.costUsd !== undefined &&
    Number.isFinite(input.costUsd) &&
    input.costUsd >= 0
  ) {
    attrs["automation.cost_usd"] = input.costUsd;
  }
  if (input.capability !== undefined && input.capability.trim() !== "") {
    attrs["automation.capability"] = sanitizeAttributeText(
      input.capability,
      "unknown",
    );
  }
  if (failureClass !== undefined) {
    attrs["automation.failure_class"] = failureClass;
  }
  if (input.credentialRef !== undefined) {
    attrs["automation.credential_ref"] = sanitizeCredentialName(
      input.credentialRef,
    );
  }
  if (input.cacheReadTokens !== undefined) {
    attrs["gen_ai.usage.cache_read_input_tokens"] = Math.max(
      0,
      Math.trunc(input.cacheReadTokens),
    );
  }
  if (input.cacheWriteTokens !== undefined) {
    attrs["gen_ai.usage.cache_creation_input_tokens"] = Math.max(
      0,
      Math.trunc(input.cacheWriteTokens),
    );
  }
  if (input.reasoningTokens !== undefined) {
    attrs["gen_ai.usage.reasoning_tokens"] = Math.max(
      0,
      Math.trunc(input.reasoningTokens),
    );
  }

  return Object.freeze(attrs);
}

function toOtlpAttributeValue(
  value: TelemetryPrimitive,
): OtlpKeyValue["value"] {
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

/** Converts flat span attributes into canonical OTLP KeyValue pairs without `factory.*` keys. */
export function toOtlpAttributes(
  attrs: OtlpSpanAttributes,
): readonly OtlpKeyValue[] {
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

/** Builds a canonical OTLP/JSON ExportTraceServiceRequest payload matching `schemas/v1/otel-span.schema.json`. */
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
  readonly version?: string | undefined;
}): OtlpSpanRecord {
  const ctx = deriveTraceContext({ traceparent: params.traceparent });
  const span: OtlpSpanEntry = Object.freeze({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    ...(params.parentSpanId !== undefined
      ? { parentSpanId: params.parentSpanId }
      : {}),
    name: params.spanName,
    kind: 3,
    startTimeUnixNano: String(params.startTimeUnixNano),
    endTimeUnixNano: String(params.endTimeUnixNano),
    attributes: toOtlpAttributes(params.attributes),
    status: Object.freeze({
      code: mapStatusCode(params.statusCode),
      ...(params.statusMessage !== undefined
        ? { message: params.statusMessage }
        : {}),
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
              name: "automation-core" as const,
              version: params.version ?? "1.0.0",
            }),
            spans: [span] as const,
          }),
        ] as const,
      }),
    ] as const,
  });
}
