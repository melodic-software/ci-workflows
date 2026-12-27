import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveTraceContext } from "#automation-core/telemetry";

import { deriveChecksTrace, parseTraceparent } from "./derive.mjs";

test("deriveChecksTrace matches automation-core deriveTraceContext byte-for-byte", () => {
  const cases = [
    { runId: "123456", runAttempt: 1, stage: "checks" },
    { runId: "987654321", runAttempt: 3, stage: "checks-repo-code" },
    {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ca902b7-01",
      runId: "123456",
      runAttempt: 1,
      stage: "checks",
    },
    {
      traceparent: "invalid-traceparent",
      runId: "555",
      runAttempt: 2,
      stage: "checks",
    },
  ];
  for (const input of cases) {
    const core = deriveTraceContext(input);
    const local = deriveChecksTrace(input);
    assert.deepEqual(local, core, JSON.stringify(input));
  }
  assert.equal(parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ca902b7-01"), null);
  assert.equal(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ca902b7-01"), null);
});
