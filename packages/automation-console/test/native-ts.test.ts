import assert from "node:assert/strict";
import { test } from "node:test";
import {
  escapeTableCell,
  formatSchemaJson,
} from "../src/shared/ndjson-format.ts";
import {
  analyzeBottlenecks,
  renderBottlenecksOutput,
} from "../src/slices/bottlenecks/bottleneck-analyzer.ts";
import { renderAutomationDashboardHtml } from "../src/slices/dashboard/html-renderer.ts";
import { AUTOMATION_LIFECYCLE_STAGES } from "../src/slices/dashboard/stage-taxonomy.ts";
import {
  computeFleetStatus,
  renderStatusOutput,
} from "../src/slices/status/status-projection.ts";
import {
  queryTraces,
  renderTraceOutput,
} from "../src/slices/trace/trace-correlator.ts";

test("Node 24 native TypeScript strips types across automation-console shared and pure slices", () => {
  assert.equal(escapeTableCell("x|y\nz"), "x\\|y z");
  const ndjson = formatSchemaJson({ kind: "ping" }, { ndjson: true });
  assert.equal(JSON.parse(ndjson).schemaVersion, 1);

  const status = computeFleetStatus([], {
    observedAt: "2026-12-05T00:00:00.000Z",
  });
  assert.equal(status.summary.repoCount, 0);
  assert.match(renderStatusOutput(status, { pretty: true }), /_none_/u);

  const bottlenecks = analyzeBottlenecks({
    events: [],
    repoSnapshots: [],
    observedAt: "2026-12-05T00:00:00.000Z",
  });
  assert.equal(bottlenecks.bottlenecks.length, 0);
  assert.match(
    renderBottlenecksOutput(bottlenecks, { pretty: true }),
    /No active bottlenecks detected/u,
  );

  const traceReport = queryTraces(
    [
      {
        kind: "lane-outcome",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa012902b7",
        lane: "work",
        stage: "implement",
        outcome: "success",
        durationMs: 1200,
        recordedAt: "2026-12-05T00:00:00.000Z",
        entityKind: "issue",
        entityId: "42",
      },
    ],
    { observedAt: "2026-12-05T00:00:00.000Z" },
  );
  assert.equal(traceReport.traces.length, 1);
  assert.match(renderTraceOutput(traceReport, { pretty: true }), /issue#42/u);

  assert.equal(AUTOMATION_LIFECYCLE_STAGES.length, 7);
  const dashboardHtml = renderAutomationDashboardHtml({
    status,
    bottlenecks,
    traces: traceReport,
  });
  assert.match(dashboardHtml, /^<!doctype html>/u);
  assert.match(dashboardHtml, /data-stage="pr-pipeline"/u);
});
