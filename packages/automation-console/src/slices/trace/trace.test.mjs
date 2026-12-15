import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "@melodic-software/automation-core";
import { buildConsoleOutcomeEvent } from "../../shared/telemetry-events.ts";
import { queryTraces, renderTraceOutput } from "./index.mjs";

/** @param {string} runId */
function makeReviewSpanAttrs(runId) {
  return buildAutomationSpanAttributes({
    capability: "pull-request-review",
    stage: "code-review",
    harness: "claude-code",
    provider: "anthropic",
    workType: "review",
    capabilityTier: "balanced",
    routingEnforcement: "catalog-enforced",
    stopReason: "completed",
    status: "pass",
    runId,
    model: "claude-sonnet-4-6",
    turnsUsed: 1,
    durationMs: 1000,
    inputTokens: 100,
    outputTokens: 20,
  });
}

test("trace slice correlates OTLP spans and lane-outcome records across stages", () => {
  const root = deriveTraceContext({
    stage: "intake",
    runId: "101",
    runAttempt: 1,
  });
  const child = deriveTraceContext({
    stage: "pr-pipeline",
    runId: "102",
    runAttempt: 1,
  });

  const otlpSpan = buildOtlpSpanRecord({
    traceparent: root.traceparent,
    spanName: "automation.intake",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000005000000000",
    statusCode: "OK",
    attributes: {
      ...buildAutomationSpanAttributes({
        capability: "work-triage",
        stage: "intake",
        harness: "claude-code",
        provider: "anthropic",
        workType: "triage",
        capabilityTier: "balanced",
        routingEnforcement: "catalog-enforced",
        stopReason: "completed",
        status: "pass",
        runId: "101",
        model: "claude-sonnet-4-6",
        turnsUsed: 1,
        durationMs: 5000,
        inputTokens: 100,
        outputTokens: 20,
      }),
      "automation.entity.kind": "issue",
      "automation.entity.id": "1333",
    },
  });
  const outcomeEvent = buildConsoleOutcomeEvent({
    lane: "code-review",
    stage: "pr-pipeline",
    outcome: "success",
    traceId: root.traceId,
    spanId: child.spanId,
    parentSpanId: root.spanId,
    entityKind: "pr",
    entityId: 99,
    durationMs: 2500,
    recordedAt: "2026-12-03T12:05:00Z",
  });

  const report = queryTraces([otlpSpan, outcomeEvent], {
    traceId: root.traceId,
    observedAt: "2026-12-03T12:10:00Z",
  });
  assert.equal(report.traces.length, 1);
  assert.equal(report.traces[0]?.spanCount, 2);
  assert.equal(report.traces[0]?.spans[0]?.parentSpanId, null);
  assert.equal(report.traces[0]?.spans[1]?.parentSpanId, root.spanId);

  const byPr = queryTraces([otlpSpan, outcomeEvent], {
    entityKind: "pr",
    entityId: 99,
  });
  assert.equal(byPr.traces.length, 1);

  const json = JSON.parse(renderTraceOutput(report, { ndjson: true }));
  assert.equal(json.kind, "trace");

  const pretty = renderTraceOutput(report, { pretty: true });
  assert.match(pretty, /Correlated OTel Traces/u);
  assert.match(pretty, /lane-outcome\.code-review/u);
});

test("queryTraces deduplicates OTLP resourceSpans and lane-outcome records sharing (traceId, spanId) so durations never double", () => {
  const ctxA = deriveTraceContext({
    stage: "code-review",
    runId: "9001",
    runAttempt: 1,
  });
  const ctxB = deriveTraceContext({
    stage: "code-review",
    runId: "9002",
    runAttempt: 1,
  });

  const makePair = (
    /** @type {typeof ctxA} */ ctx,
    /** @type {number} */ runId,
    /** @type {number} */ prNum,
    /** @type {number} */ durationMs,
    /** @type {number} */ startMs,
  ) => [
    buildOtlpSpanRecord({
      traceparent: ctx.traceparent,
      spanName: "automation.code-review.pull-request-review",
      startTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
      endTimeUnixNano: String(BigInt(startMs + durationMs) * 1_000_000n),
      statusCode: "OK",
      attributes: {
        ...makeReviewSpanAttrs(String(runId)),
        "automation.entity.kind": "pr",
        "automation.entity.id": String(prNum),
      },
    }),
    buildConsoleOutcomeEvent({
      lane: "pull-request-review",
      stage: "code-review",
      outcome: "success",
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      runId,
      entityKind: "pr",
      entityId: prNum,
      durationMs,
      recordedAt: new Date(startMs + durationMs).toISOString(),
    }),
  ];

  const records = [
    ...makePair(ctxA, 9001, 501, 98_000, Date.parse("2026-12-10T10:00:00Z")),
    ...makePair(ctxB, 9002, 502, 41_000, Date.parse("2026-12-10T10:05:00Z")),
  ];

  const report = queryTraces(records, { observedAt: "2026-12-10T10:10:00Z" });
  assert.equal(report.traces.length, 2);
  const allSpans = report.traces.flatMap((t) => t.spans);
  assert.equal(
    allSpans.length,
    2,
    "expected 1 deduplicated span per (traceId, spanId), not paired duplicates",
  );
  const durations = allSpans
    .map((s) => s.durationMs)
    .sort((a, b) => (b ?? 0) - (a ?? 0));
  assert.deepEqual(durations, [98_000, 41_000]);
  assert.equal(allSpans[0]?.name, "automation.code-review.pull-request-review");
});

test("queryTraces merges missing duration or metadata across OTLP span and lane-outcome regardless of record order", () => {
  const ctx = deriveTraceContext({
    stage: "code-review",
    runId: "9101",
    runAttempt: 1,
  });
  const startMs = Date.parse("2026-12-10T11:00:00Z");
  const zeroOtlp = buildOtlpSpanRecord({
    traceparent: ctx.traceparent,
    spanName: "automation.code-review.pull-request-review",
    startTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
    endTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
    statusCode: "OK",
    attributes: makeReviewSpanAttrs("9101"),
  });
  const richOutcome = buildConsoleOutcomeEvent({
    lane: "pull-request-review",
    stage: "code-review",
    outcome: "success",
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    runId: 9101,
    entityKind: "pr",
    entityId: 601,
    durationMs: 73_000,
    recordedAt: "2026-12-10T11:01:13Z",
  });

  for (const ordered of [
    [zeroOtlp, richOutcome],
    [richOutcome, zeroOtlp],
  ]) {
    const report = queryTraces(ordered, { observedAt: "2026-12-10T11:05:00Z" });
    assert.equal(report.traces.length, 1);
    assert.equal(report.traces[0]?.spanCount, 1);
    const sp = report.traces[0]?.spans[0];
    assert.equal(sp?.name, "automation.code-review.pull-request-review");
    assert.equal(sp?.durationMs, 73_000);
    assert.equal(sp?.entityKind, "pr");
    assert.equal(sp?.entityId, "601");
  }
});
