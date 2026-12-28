import assert from "node:assert/strict";
import test from "node:test";

import { CRITICAL_CASES } from "./empirical-critical.fixture.ts";
import { EMPIRICAL_REVERSIBLE_OR_FP_CASES } from "./empirical-reversible.fixture.ts";
import { TAKEOVER_CASES } from "./empirical-takeover.fixture.ts";
import { evaluateMergeRiskPolicy } from "./index.ts";

test("empirical matrix: all 13 false-positive/reversible open PR shapes evaluate to allow or allow-with-digest", () => {
  for (const item of EMPIRICAL_REVERSIBLE_OR_FP_CASES) {
    const decision = evaluateMergeRiskPolicy(item.input);
    assert.equal(
      decision.tier,
      item.expectedTier,
      `${item.id}: expected tier ${item.expectedTier}`,
    );
    assert.equal(
      decision.holdRequired,
      item.expectedHold,
      `${item.id}: expected holdRequired=${String(item.expectedHold)}`,
    );
  }
});

test("empirical matrix: all critical live-prod, org-ruleset, token-broker, and control-weakening PR shapes hold", () => {
  for (const item of [...CRITICAL_CASES, ...TAKEOVER_CASES]) {
    const decision = evaluateMergeRiskPolicy(item.input);
    assert.equal(
      decision.tier,
      item.expectedTier,
      `${item.id}: expected tier ${item.expectedTier}`,
    );
    assert.equal(
      decision.holdRequired,
      item.expectedHold,
      `${item.id}: expected holdRequired=${String(item.expectedHold)}`,
    );
  }
});
