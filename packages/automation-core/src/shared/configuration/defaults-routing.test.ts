import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_STAGE_ROUTING } from "./index.ts";

test("DEFAULT_STAGE_ROUTING is canonical across all stages including deterministic-failure escalation and telemetry-analysis", () => {
  assert.deepEqual(DEFAULT_STAGE_ROUTING["work-implementation"]?.escalateOn, [
    "deterministic-failure",
  ]);
  assert.equal(
    DEFAULT_STAGE_ROUTING["work-implementation"]?.escalationEffort,
    "xhigh",
  );
  assert.deepEqual(
    DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.escalateOn,
    ["deterministic-failure"],
  );
  assert.equal(
    DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.escalationEffort,
    "xhigh",
  );
  assert.equal(
    DEFAULT_STAGE_ROUTING["spec-verify"]?.profile?.capabilityTier,
    "balanced",
  );
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.maxTurns, 20);
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.mode, "enforcing");
  assert.equal(
    DEFAULT_STAGE_ROUTING["spec-verify"]?.prompt,
    "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
  );
  assert.equal(
    DEFAULT_STAGE_ROUTING["telemetry-analysis"]?.profile?.capabilityTier,
    "balanced",
  );
  assert.equal(DEFAULT_STAGE_ROUTING["telemetry-analysis"]?.effort, "low");
  assert.equal(DEFAULT_STAGE_ROUTING["telemetry-analysis"]?.maxTurns, 10);
  assert.equal(DEFAULT_STAGE_ROUTING["telemetry-analysis"]?.prompt, "");
  assert.equal(DEFAULT_STAGE_ROUTING["telemetry-analysis"]?.schema, "");
});
