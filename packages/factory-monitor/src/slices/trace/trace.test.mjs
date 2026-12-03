import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "../../../../factory-core/src/index.mjs";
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
