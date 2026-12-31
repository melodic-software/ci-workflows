import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG, DEFAULT_STAGE_ROUTING } from "./index.ts";

test("DEFAULT_STAGE_ROUTING sets unhobbled turn backstops, opt-in pre-push cleanup, opt-in spec-verify, and omits zero-LLM telemetry-analysis", () => {
  assert.deepEqual(DEFAULT_STAGE_ROUTING["work-implementation"]?.escalateOn, [
    "deterministic-failure",
  ]);
  assert.equal(DEFAULT_STAGE_ROUTING["work-implementation"]?.escalationEffort, "xhigh");
  assert.equal(DEFAULT_STAGE_ROUTING["work-implementation"]?.maxTurns, 80);
  assert.equal(DEFAULT_STAGE_ROUTING["work-implementation"]?.prePushSimplify, undefined);
  assert.deepEqual(DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.escalateOn, [
    "deterministic-failure",
  ]);
  assert.equal(DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.escalationEffort, "xhigh");
  assert.equal(DEFAULT_STAGE_ROUTING["pull-request-unblocking"]?.maxTurns, 60);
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
  assert.equal(DEFAULT_STAGE_ROUTING["merge-risk-classifier"]?.maxTurns, 20);
  assert.equal(DEFAULT_STAGE_ROUTING["mutation-testing"]?.maxTurns, 30);
  assert.equal(DEFAULT_STAGE_ROUTING.exploration?.maxTurns, 40);
  assert.equal(DEFAULT_STAGE_ROUTING["code-simplification"]?.maxTurns, 45);
  assert.equal(DEFAULT_STAGE_ROUTING["code-tidying"]?.maxTurns, 35);
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.enabled, false);
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.maxTurns, 35);
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.mode, "advisory");
  assert.equal(
    DEFAULT_STAGE_ROUTING["spec-verify"]?.prompt,
    "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
  );
  assert.equal(DEFAULT_STAGE_ROUTING["telemetry-analysis"], undefined);
  assert.equal(DEFAULT_AUTOMATION_CONFIG.stages["telemetry-analysis"]?.enabled, true);
  assert.equal(DEFAULT_AUTOMATION_CONFIG.stages["spec-verify"]?.enabled, false);
  assert.equal(DEFAULT_AUTOMATION_CONFIG.implementation.inlineRefine.enabled, false);
});

test("each default stage names its level", () => {
  const levels = Object.fromEntries(
    Object.entries(DEFAULT_STAGE_ROUTING).map(([stage, { profile }]) => [
      stage,
      profile?.capabilityTier,
    ]),
  );
  assert.deepEqual(levels, {
    "work-triage": "balanced",
    "triage-work-item": "balanced",
    triage: "balanced",
    exploration: "balanced",
    research: "strong",
    investigation: "strong",
    "work-implementation": "strong",
    "code-review": "frontier",
    "security-review": "frontier",
    "spec-verify": "frontier",
    specVerify: "frontier",
    "merge-risk-classifier": "balanced",
    "pull-request-unblocking": "balanced",
    "code-simplification": "balanced",
    "code-tidying": "balanced",
    "architecture-scanning": "strong",
    "mutation-testing": "balanced",
    "ad-hoc": "balanced",
  });
  assert.equal(DEFAULT_STAGE_ROUTING["code-review"]?.effort, "medium");
  assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"]?.effort, "medium");
  assert.equal(DEFAULT_STAGE_ROUTING["merge-risk-classifier"]?.effort, "low");
});

test("code-review and security-review enable incremental review by default", () => {
  const expected = {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  };
  for (const stage of ["code-review", "security-review"] as const) {
    assert.deepEqual(DEFAULT_STAGE_ROUTING[stage]?.incremental, expected, `${stage} routing`);
    assert.deepEqual(
      DEFAULT_AUTOMATION_CONFIG.stages[stage]?.incremental,
      expected,
      `${stage} policy`,
    );
  }
});

test("the stage defaults and the routing defaults give each stage the same mode", () => {
  const inBoth = Object.entries(DEFAULT_AUTOMATION_CONFIG.stages).filter(
    ([stage, { mode }]) => mode && DEFAULT_STAGE_ROUTING[stage]?.mode,
  );
  assert.ok(inBoth.some(([stage]) => stage === "spec-verify"));
  assert.deepEqual(
    inBoth.map(([stage, { mode }]) => [stage, mode]),
    inBoth.map(([stage]) => [stage, DEFAULT_STAGE_ROUTING[stage]?.mode]),
  );
});
