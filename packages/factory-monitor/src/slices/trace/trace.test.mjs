import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "@melodic-software/factory-core";
import { queryTraces, renderTraceOutput } from "./index.mjs";

test("trace slice correlates OTLP spans and lane-outcome records across stages", () => {
  const root = deriveTraceContext({
    entityKind: "issue",
    entityId: 1333,
    stage: "intake",
    runId: 101,
    runAttempt: 1,
  });
  const child = deriveTraceContext({
    parentTraceparent: root.traceparent,
    entityKind: "pr",
    entityId: 99,
    stage: "pr-pipeline",
    lane: "code-review",
    runId: 102,
    runAttempt: 1,
  });

  const otlpSpan = buildOtlpSpanRecord({
    traceId: root.traceId,
    spanId: root.spanId,
    name: "factory.intake",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000005000000000",
    status: "ok",
    attributes: buildFactorySpanAttributes({
      pipelineName: "factory-intake",
      taskName: "intake-triage",
      runId: 101,
      taskResult: "success",
      stage: "intake",
      entityKind: "issue",
      entityId: 1333,
    }),
  });
  const outcomeEvent = buildLaneOutcomeEvent({
    lane: "code-review",
    stage: "pr-pipeline",
    outcome: "success",
    traceId: child.traceId,
    spanId: child.spanId,
    parentSpanId: child.parentSpanId,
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
    entityKind: "pr",
    entityId: 501,
    stage: "code-review",
    lane: "factory-pr-pipeline",
    runId: 9001,
    runAttempt: 1,
  });
  const ctxB = deriveTraceContext({
    entityKind: "pr",
    entityId: 502,
    stage: "code-review",
    lane: "factory-pr-pipeline",
    runId: 9002,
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
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      name: "factory.code-review.factory-pr-pipeline",
      startTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
      endTimeUnixNano: String(BigInt(startMs + durationMs) * 1_000_000n),
      status: "ok",
      attributes: buildFactorySpanAttributes({
        pipelineName: "factory-pr-pipeline",
        taskName: "factory-pr-pipeline",
        runId,
        taskResult: "success",
        stage: "code-review",
        entityKind: "pr",
        entityId: prNum,
      }),
    }),
    buildLaneOutcomeEvent({
      lane: "factory-pr-pipeline",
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
  assert.equal(allSpans[0]?.name, "factory.code-review.factory-pr-pipeline");
});

test("queryTraces merges missing duration or metadata across OTLP span and lane-outcome regardless of record order", () => {
  const ctx = deriveTraceContext({
    entityKind: "pr",
    entityId: 601,
    stage: "code-review",
    lane: "factory-pr-pipeline",
    runId: 9101,
    runAttempt: 1,
  });
  const startMs = Date.parse("2026-12-10T11:00:00Z");
  const zeroOtlp = buildOtlpSpanRecord({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    name: "factory.code-review.factory-pr-pipeline",
    startTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
    endTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
    status: "ok",
    attributes: buildFactorySpanAttributes({
      pipelineName: "factory-pr-pipeline",
      taskName: "factory-pr-pipeline",
      runId: 9101,
      taskResult: "success",
      stage: "code-review",
    }),
  });
  const richOutcome = buildLaneOutcomeEvent({
    lane: "factory-pr-pipeline",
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
    assert.equal(sp?.name, "factory.code-review.factory-pr-pipeline");
    assert.equal(sp?.durationMs, 73_000);
    assert.equal(sp?.entityKind, "pr");
    assert.equal(sp?.entityId, "601");
  }
});
