/**
 * Deterministic W3C `traceparent` and OTLP/JSON span builder with `cicd.*` and `gen_ai.*`
 * semantic attributes aligned with `schemas/lane-outcome.v1.schema.json`.
 */

import { createHash } from "node:crypto";

/**
 * Compute deterministic W3C trace context (`traceId`, `spanId`, `traceparent`).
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
  const traceId = createHash("sha256")
    .update(`lane-outcome:${runId}:${runAttempt}`)
    .digest("hex")
    .slice(0, 32);
  const spanId = createHash("sha256")
    .update(`${traceId}:${job}:${lane}:${credentialSecretName}`)
    .digest("hex")
    .slice(0, 16);
  return Object.freeze({
    traceId,
    spanId,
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
            spans: [
              {
                traceId: span.traceId,
                spanId: span.spanId,
                name: span.name,
                kind: 1,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes,
                status: { code: span.status === "ok" ? 1 : 2 },
              },
            ],
          },
        ],
      },
    ],
  });
}
