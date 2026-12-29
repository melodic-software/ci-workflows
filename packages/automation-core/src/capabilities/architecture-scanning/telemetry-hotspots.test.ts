import assert from "node:assert/strict";
import { test } from "node:test";

import { extractTelemetryHotspots } from "./telemetry-hotspots.ts";

test("a workflow is a hotspot from its failure rate, its failure count or its own signal", () => {
  const { hotspots } = extractTelemetryHotspots({
    workflows: [
      { name: "quiet", failureRate: 0.07, failureCount: 1 },
      { name: "rate", failRate: 0.3, failures: 1 },
      { workflow: "few", failures: 2 },
      { id: "many", failureCount: 5 },
      { stage: "told", summary: "slow" },
      { failures: 9 },
      "text",
    ],
  });
  assert.deepEqual(
    [...hotspots].sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: "few", severity: "medium", signal: 'workflow "few" showed 2 recent failures' },
      { name: "many", severity: "high", signal: 'workflow "many" showed 5 recent failures' },
      {
        name: "rate",
        severity: "high",
        signal: 'workflow "rate" showed 30% failure rate, 1 recent failures',
      },
      { name: "told", severity: "medium", signal: "slow" },
    ].map((hotspot) => ({ ...hotspot, kind: "workflow" })),
  );
});
