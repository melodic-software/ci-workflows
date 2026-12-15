import assert from "node:assert/strict";
import { test } from "node:test";
import { createMonitorDaemon } from "./index.mjs";

test("daemon snapshots reuse immutable KPI history until the next cycle", async () => {
  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo: "sample" }],
    token: null,
    enableLiveTelemetry: false,
    fetchRepo: async (target, observedAt) => ({
      ...target,
      observedAt,
      prs: [],
    }),
  });
  try {
    const initial = daemon.getState().history;
    const first = await daemon.runCycle();
    assert.equal(initial.length, 0);
    assert.equal(first.history.length, 1);
    assert.ok(Object.isFrozen(first.history));
    assert.equal(daemon.getState().history, first.history);
    const second = await daemon.runCycle();
    assert.equal(first.history.length, 1);
    assert.notEqual(second.history, first.history);
    assert.equal(daemon.getState().history, second.history);
    assert.deepEqual(second.history, [
      first.bottlenecks.kpiRollup,
      second.bottlenecks.kpiRollup,
    ]);
  } finally {
    daemon.stop();
  }
});
