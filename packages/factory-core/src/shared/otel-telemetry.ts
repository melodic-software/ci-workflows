/**
 * Pure deterministic W3C `traceparent` propagation and OTLP/JSON span builder with `cicd.*`
 * and `gen_ai.*` semantic attributes aligned with `schemas/lane-outcome.v1.schema.json`.
 * Zero Node builtins, zero I/O.
 */

import { sha256Hex } from "./sha256.ts";

const TRACEPARENT_PATTERN =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

function nonZeroHex(seed: string, length: number): string {
  const digest = sha256Hex(seed).slice(0, length);
  if (/^0+$/u.test(digest)) {
    return `${digest.slice(0, -1)}1`;
  }
  return digest;
}

export interface ParsedTraceparent {
  readonly version: string;
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: string;
  readonly sampled: boolean;
}

/**
 * Parse and validate a W3C `traceparent` header (`00-<32hex>-<16hex>-<2hex>`).
 */
export function parseTraceparent(header: unknown): ParsedTraceparent | null {
  if (typeof header !== "string") return null;
  const trimmed = header.trim();
  const match = TRACEPARENT_PATTERN.exec(trimmed);
  if (!match) return null;
  const version = match[1] as string;
  const traceId = match[2] as string;
  const parentSpanId = match[3] as string;
  const traceFlags = match[4] as string;
  if (
    version === "ff" ||
    traceId === ZERO_TRACE_ID ||
    parentSpanId === ZERO_SPAN_ID
  ) {
    return null;
  }
  const flagsByte = Number.parseInt(traceFlags, 16);
  return Object.freeze({
    version,
    traceId,
    parentSpanId,
    traceFlags,
    sampled: (flagsByte & 1) === 1,
  });
}

export function isValidTraceparent(header: unknown): boolean {
  return parseTraceparent(header) !== null;
}

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
}

export interface DerivedTraceContext extends TraceContext {
  readonly parentSpanId: string | null;
}

/**
 * Compute deterministic W3C trace context (`traceId`, `spanId`, `traceparent`).
 */
export function buildTraceContext({
  runId,
  runAttempt,
  job,
  lane,
  credentialSecretName,
}: {
  readonly runId: string | number;
  readonly runAttempt: string | number;
  readonly job: string;
  readonly lane: string;
  readonly credentialSecretName: string;
}): TraceContext {
  const traceId = nonZeroHex(`lane-outcome:${runId}:${runAttempt}`, 32);
  const spanId = nonZeroHex(
    `${traceId}:${job}:${lane}:${credentialSecretName}`,
    16,
  );
  return Object.freeze({
    traceId,
    spanId,
    traceparent: `00-${traceId}-${spanId}-01`,
  });
}

export interface DeriveTraceContextInput {
  readonly parentTraceparent?: string | null | undefined;
  readonly runId?: string | number | undefined;
  readonly runAttempt?: string | number | undefined;
  readonly job?: string | undefined;
  readonly lane?: string | undefined;
  readonly stage?: string | undefined;
  readonly entityKind?: string | undefined;
  readonly entityId?: string | number | undefined;
  readonly credentialSecretName?: string | undefined;
  readonly legId?: string | undefined;
}

/**
 * Propagate or initialize W3C `traceparent` across `Issue -> Lane -> Run -> Agent -> PR -> Merge`.
 */
export function deriveTraceContext(
  input: DeriveTraceContextInput = {},
): DerivedTraceContext {
  const parsedParent = parseTraceparent(input.parentTraceparent);
  const runId = input.runId ?? 0;
  const runAttempt = input.runAttempt ?? 1;
  const stage = input.stage ?? "";
  const job = input.job ?? "";
  const lane = input.lane ?? "";
  const entityKind = input.entityKind ?? "";
  const entityId = input.entityId ?? "";
  const cred = input.credentialSecretName ?? "";
  const legId = typeof input.legId === "string" ? input.legId.trim() : "";

  const traceId = parsedParent
    ? parsedParent.traceId
    : entityKind && entityId !== ""
      ? nonZeroHex(`factory-trace:${entityKind}:${entityId}`, 32)
      : nonZeroHex(`lane-outcome:${runId}:${runAttempt}`, 32);
  const parentSpanId = parsedParent ? parsedParent.parentSpanId : null;
  const parentSpanSeed = parentSpanId ?? "root";
  const baseSpanSeed = `${traceId}:${parentSpanSeed}:${runId}:${runAttempt}:${stage}:${job}:${lane}:${entityKind}:${entityId}:${cred}`;
  const spanSeed = legId ? `${baseSpanSeed}:${legId}` : baseSpanSeed;
  let spanId = nonZeroHex(spanSeed, 16);
  if (parentSpanId !== null && spanId === parentSpanId) {
    spanId = nonZeroHex(`${spanSeed}:child`, 16);
  }
  return Object.freeze({
    traceId,
    spanId,
    parentSpanId,
    traceparent: `00-${traceId}-${spanId}-01`,
  });
}

export interface FactorySpanAttributesInput {
  readonly pipelineName: string;
  readonly taskName: string;
  readonly runId: string | number;
  readonly taskResult: "success" | "failure" | "skipped" | "cancelled";
  readonly stage?: string;
  readonly entityKind?: string;
  readonly entityId?: string | number;
  readonly providerSystem?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
}

/**
 * Build standard redacted OTel `cicd.*` and `gen_ai.*` attributes.
 */
export function buildFactorySpanAttributes({
  pipelineName,
  taskName,
  runId,
  taskResult,
  stage,
  entityKind,
  entityId,
  providerSystem,
  model,
  inputTokens,
  outputTokens,
  cacheReadTokens,
}: FactorySpanAttributesInput): Readonly<
  Record<string, string | number | boolean>
> {
  const attrs: Record<string, string | number | boolean> = {
    "cicd.pipeline.name": pipelineName,
    "cicd.pipeline.task.name": taskName,
    "cicd.pipeline.run.id": String(runId),
    "cicd.pipeline.task.run.result": taskResult,
  };
  if (stage) attrs["cicd.pipeline.stage"] = stage;
  if (entityKind) attrs["factory.entity.kind"] = entityKind;
  if (entityId !== undefined && String(entityId) !== "") {
    attrs["factory.entity.id"] = String(entityId);
  }
  if (providerSystem) attrs["gen_ai.system"] = providerSystem;
  if (model) attrs["gen_ai.request.model"] = model;
  if (typeof inputTokens === "number") {
    attrs["gen_ai.usage.input_tokens"] = inputTokens;
  }
  if (typeof outputTokens === "number") {
    attrs["gen_ai.usage.output_tokens"] = outputTokens;
  }
  if (typeof cacheReadTokens === "number") {
    attrs["gen_ai.usage.cache_read.input_tokens"] = cacheReadTokens;
  }
  return Object.freeze(attrs);
}

/**
 * Build a minimal redacted OTLP/JSON span payload (never embeds raw prompt or secrets).
 */
export function buildOtlpSpanRecord(span: {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | null | undefined;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: "ok" | "error";
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}) {
  const attributes = Object.entries(span.attributes).map(([key, value]) => {
    if (typeof value === "boolean") {
      return { key, value: { boolValue: value } };
    }
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
  const spanObj: Record<string, unknown> = {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: 1,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes,
    status: { code: span.status === "ok" ? 1 : 2 },
  };
  return Object.freeze({
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "factory-core" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "factory-core" },
            spans: [spanObj],
          },
        ],
      },
    ],
  });
}

export interface LaneOutcomeEventInput {
  readonly lane: string;
  readonly stage: string;
  readonly legId?: string | null;
  readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
  readonly failureClass?: string | null;
  readonly handoff?: boolean | null;
  readonly handoffReason?: string | null;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | null;
  readonly runId?: number | string | null;
  readonly runAttempt?: number | string | null;
  readonly entityKind?: string | null;
  readonly entityId?: string | number | null;
  readonly durationMs?: number | null;
  readonly turns?: number | null;
  readonly maxTurns?: number | null;
  readonly models?: readonly string[];
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly costUsd?: number | null;
  readonly recordedAt: string;
}

/**
 * Build a redacted public-safe `lane-outcome` JSONL telemetry record.
 */
export function buildLaneOutcomeEvent(input: LaneOutcomeEventInput) {
  const rawOutcome = String(input.outcome);
  const normalizedOutcome =
    rawOutcome === "skipped"
      ? "skip"
      : rawOutcome === "cancelled"
        ? "cancellation"
        : input.outcome;
  const legId = typeof input.legId === "string" ? input.legId.trim() : "";
  const handoffReason =
    typeof input.handoffReason === "string" ? input.handoffReason.trim() : "";
  return Object.freeze({
    schemaVersion: 1 as const,
    kind: "lane-outcome" as const,
    recordedAt: input.recordedAt,
    lane: input.lane,
    stage: input.stage,
    ...(legId ? { legId } : {}),
    outcome: normalizedOutcome,
    ...(input.failureClass ? { failureClass: input.failureClass } : {}),
    ...(typeof input.handoff === "boolean" ? { handoff: input.handoff } : {}),
    ...(handoffReason ? { handoffReason } : {}),
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    ...(input.runId !== undefined && input.runId !== null
      ? { runId: Number(input.runId) }
      : {}),
    ...(input.runAttempt !== undefined && input.runAttempt !== null
      ? { runAttempt: Number(input.runAttempt) }
      : {}),
    ...(input.entityKind ? { entityKind: input.entityKind } : {}),
    ...(input.entityId !== undefined && input.entityId !== null
      ? { entityId: String(input.entityId) }
      : {}),
    ...(typeof input.durationMs === "number"
      ? { durationMs: input.durationMs }
      : {}),
    ...(typeof input.turns === "number" ? { turns: input.turns } : {}),
    ...(typeof input.maxTurns === "number" ? { maxTurns: input.maxTurns } : {}),
    ...(Array.isArray(input.models) && input.models.length > 0
      ? { models: Object.freeze(input.models.slice(0, 8)) }
      : {}),
    ...(typeof input.inputTokens === "number" ||
    typeof input.outputTokens === "number" ||
    typeof input.cacheReadTokens === "number"
      ? {
          usage: Object.freeze({
            input: input.inputTokens ?? 0,
            output: input.outputTokens ?? 0,
            cacheRead: input.cacheReadTokens ?? 0,
          }),
        }
      : {}),
    ...(typeof input.costUsd === "number" ? { costUsd: input.costUsd } : {}),
  });
}
