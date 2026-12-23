import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG, DEFAULT_STAGE_ROUTING } from "./index.ts";

test("DEFAULT_STAGE_ROUTING sets unhobbled turn backstops, default-on pre-push cleanup, opt-in spec-verify, and omits zero-LLM telemetry-analysis", () => {
  assert.deepEqual(DEFAULT_STAGE_ROUTING["work-implementation"]?.escalateOn, [
    "deterministic-failure",
  ]);
  assert.equal(
    DEFAULT_STAGE_ROUTING["work-implementation"]?.escalationEffort,
    "xhigh",
  );
  assert.equal(DEFAULT_STAGE_ROUTING["work-implementation"]?.maxTurns, 80);
  assert.equal(
    DEFAULT_STAGE_ROUTING["work-implementation"]?.prePushSimplify,
    true,
  );
  assert.deepEqual(
    DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.escalateOn,
    ["deterministic-failure"],
  );
  assert.equal(
    DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.escalationEffort,
    "xhigh",
  );
  for (const [stage, config] of Object.entries(DEFAULT_STAGE_ROUTING)) {
    assert.equal(
      config.escalateOn === undefined,
      config.escalationEffort === undefined,
      `${stage}: escalateOn does nothing without an escalationEffort`,
    );
  }
  assert.equal(DEFAULT_STAGE_ROUTING["work-triage"]?.maxTurns, 25);
  assert.equal(DEFAULT_STAGE_ROUTING["code-review"]?.maxTurns, 35);
  assert.equal(DEFAULT_STAGE_ROUTING["security-review"]?.maxTurns, 40);
  assert.equal(DEFAULT_STAGE_ROUTING["code-simplification"]?.maxTurns, 45);
  assert.equal(DEFAULT_STAGE_ROUTING["code-tidying"]?.maxTurns, 35);
  assert.equal(
    DEFAULT_STAGE_ROUTING["spec-verify"]?.profile?.capabilityTier,
    "balanced",
  );
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.enabled, false);
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.maxTurns, 35);
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.mode, "enforcing");
  assert.equal(
    DEFAULT_STAGE_ROUTING["spec-verify"]?.prompt,
    "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
  );
  assert.equal(DEFAULT_STAGE_ROUTING["telemetry-analysis"], undefined);
  assert.equal(
    DEFAULT_AUTOMATION_CONFIG.stages["telemetry-analysis"]?.enabled,
    true,
  );
  assert.equal(DEFAULT_AUTOMATION_CONFIG.stages["spec-verify"]?.enabled, false);
  assert.equal(
    DEFAULT_AUTOMATION_CONFIG.implementation.inlineRefine.enabled,
    false,
  );
});
