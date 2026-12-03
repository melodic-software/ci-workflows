/**
 * Deterministic W3C `traceparent` propagation and OTLP/JSON span builder with `cicd.*`
 * and `gen_ai.*` semantic attributes aligned with `schemas/lane-outcome.v1.schema.json`.
 */

import { createHash } from "node:crypto";

const TRACEPARENT_PATTERN =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

/**
 * Compute a non-zero lowercase hex digest slice from `seed`.
 * @param {string} seed
 * @param {number} length
 * @returns {string}
 */
function nonZeroHex(seed, length) {
  const digest = createHash("sha256")
    .update(seed)
    .digest("hex")
    .slice(0, length);
  if (/^0+$/u.test(digest)) {
    return `${digest.slice(0, -1)}1`;
  }
  return digest;
}

/**
 * Parse and validate a W3C `traceparent` header (`00-<32hex>-<16hex>-<2hex>`).
 * Rejects version `ff`, all-zero `trace-id`, and all-zero `parent-id`.
 * @param {unknown} header
 * @returns {{
 *   readonly version: string;
 *   readonly traceId: string;
 *   readonly parentSpanId: string;
 *   readonly traceFlags: string;
 *   readonly sampled: boolean;
 * } | null}
 */
export function parseTraceparent(header) {
  if (typeof header !== "string") return null;
  const trimmed = header.trim();
  const match = TRACEPARENT_PATTERN.exec(trimmed);
  if (!match) return null;
  const version = /** @type {string} */ (match[1]);
  const traceId = /** @type {string} */ (match[2]);
  const parentSpanId = /** @type {string} */ (match[3]);
  const traceFlags = /** @type {string} */ (match[4]);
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

/**
 * Return `true` when `header` is a valid W3C `traceparent` string.
 * @param {unknown} header
 * @returns {boolean}
 */
export function isValidTraceparent(header) {
  return parseTraceparent(header) !== null;
}

/**
 * Compute deterministic W3C trace context (`traceId`, `spanId`, `traceparent`).
 * Preserved signature for existing callers without parent propagation.
 * @param {{
 *   readonly runId: string | number;
 *   readonly runAttempt: string | number;
 *   readonly job: string;
 *   readonly lane: string;
 *   readonly credentialSecretName: string;
 * }} input
 */
export function buildTraceContext({
  runId,
  runAttempt,
  job,
  lane,
  credentialSecretName,
}) {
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

/**
 * Propagate or initialize W3C `traceparent` across `Issue -> Lane -> Run -> Agent -> PR -> Merge`.
 * When `parentTraceparent` is valid, preserves its `traceId` and sets `parentSpanId`.
 * @param {{
 *   readonly parentTraceparent?: string | null | undefined;
 *   readonly runId?: string | number | undefined;
 *   readonly runAttempt?: string | number | undefined;
 *   readonly job?: string | undefined;
 *   readonly lane?: string | undefined;
 *   readonly stage?: string | undefined;
 *   readonly entityKind?: string | undefined;
 *   readonly entityId?: string | number | undefined;
 *   readonly credentialSecretName?: string | undefined;
 * }} input
 */
export function deriveTraceContext(input = {}) {
  const parsedParent = parseTraceparent(input.parentTraceparent);
  const runId = input.runId ?? 0;
  const runAttempt = input.runAttempt ?? 1;
  const stage = input.stage ?? "";
  const job = input.job ?? "";
  const lane = input.lane ?? "";
  const entityKind = input.entityKind ?? "";
  const entityId = input.entityId ?? "";
  const cred = input.credentialSecretName ?? "";

  const traceId = parsedParent
    ? parsedParent.traceId
    : entityKind && entityId !== ""
      ? nonZeroHex(`factory-trace:${entityKind}:${entityId}`, 32)
      : nonZeroHex(`lane-outcome:${runId}:${runAttempt}`, 32);
  const parentSpanId = parsedParent ? parsedParent.parentSpanId : null;
  const parentSpanSeed = parentSpanId ?? "root";
  const spanSeed = `${traceId}:${parentSpanSeed}:${runId}:${runAttempt}:${stage}:${job}:${lane}:${entityKind}:${entityId}:${cred}`;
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

/**
 * Build standard redacted OTel `cicd.*` and `gen_ai.*` attributes (never embeds raw prompt or secrets).
 * @param {{
 *   readonly pipelineName: string;
 *   readonly taskName: string;
 *   readonly runId: string | number;
 *   readonly taskResult: "success" | "failure" | "skipped" | "cancelled";
 *   readonly stage?: string;
 *   readonly entityKind?: string;
 *   readonly entityId?: string | number;
 *   readonly providerSystem?: string;
 *   readonly model?: string;
 *   readonly inputTokens?: number;
 *   readonly outputTokens?: number;
 *   readonly cacheReadTokens?: number;
 * }} input
 * @returns {Readonly<Record<string, string | number | boolean>>}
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
}) {
  /** @type {Record<string, string | number | boolean>} */
  const attrs = {
    "cicd.pipeline.name": pipelineName,
    "cicd.pipeline.task.name": taskName,
    "cicd.pipeline.run.id": String(runId),
    "cicd.pipeline.task.run.result": taskResult,
  };
  if (stage) {
    attrs["cicd.pipeline.stage"] = stage;
  }
  if (entityKind) {
    attrs["factory.entity.kind"] = entityKind;
  }
  if (entityId !== undefined && String(entityId) !== "") {
    attrs["factory.entity.id"] = String(entityId);
  }
  if (providerSystem) {
    attrs["gen_ai.system"] = providerSystem;
  }
  if (model) {
    attrs["gen_ai.request.model"] = model;
  }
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
 * @param {{
 *   readonly traceId: string;
 *   readonly spanId: string;
 *   readonly parentSpanId?: string | null | undefined;
 *   readonly name: string;
 *   readonly startTimeUnixNano: string;
 *   readonly endTimeUnixNano: string;
 *   readonly status: "ok" | "error";
 *   readonly attributes: Readonly<Record<string, string | number | boolean>>;
 * }} span
 */
export function buildOtlpSpanRecord(span) {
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
  /** @type {Record<string, unknown>} */
  const spanObj = {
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

/**
 * Build a redacted public-safe `lane-outcome` JSONL telemetry record.
 * @param {{
 *   readonly lane: string;
 *   readonly stage: string;
 *   readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
 *   readonly failureClass?: string | null;
 *   readonly traceId: string;
 *   readonly spanId: string;
 *   readonly parentSpanId?: string | null;
 *   readonly runId?: number | string | null;
 *   readonly runAttempt?: number | string | null;
 *   readonly entityKind?: string | null;
 *   readonly entityId?: string | number | null;
 *   readonly durationMs?: number | null;
 *   readonly turns?: number | null;
 *   readonly maxTurns?: number | null;
 *   readonly models?: readonly string[];
 *   readonly inputTokens?: number | null;
 *   readonly outputTokens?: number | null;
 *   readonly cacheReadTokens?: number | null;
 *   readonly costUsd?: number | null;
 *   readonly recordedAt: string;
 * }} input
 */
export function buildLaneOutcomeEvent(input) {
  const rawOutcome = String(input.outcome);
  const normalizedOutcome =
    rawOutcome === "skipped"
      ? "skip"
      : rawOutcome === "cancelled"
        ? "cancellation"
        : input.outcome;
  return Object.freeze({
    schemaVersion: 1,
    kind: "lane-outcome",
    recordedAt: input.recordedAt,
    lane: input.lane,
    stage: input.stage,
    outcome: normalizedOutcome,
    ...(input.failureClass ? { failureClass: input.failureClass } : {}),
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
