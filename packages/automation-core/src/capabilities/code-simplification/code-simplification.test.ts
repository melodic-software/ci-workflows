import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { evaluateSimplifyCadence, selectSimplifyTargets } from "./index.ts";

test("evaluateSimplifyCadence triggers when merge threshold is reached", () => {
  const notYet = evaluateSimplifyCadence({
    policy: DEFAULT_AUTOMATION_CONFIG.simplification,
    mergesSinceLastRun: 3,
    commitsSinceLastRun: 12,
    hoursSinceLastRun: 10,
  });
  assert.equal(notYet.due, false);
  assert.equal(notYet.remainingBeforeTrigger, 2);

  const due = evaluateSimplifyCadence({
    policy: DEFAULT_AUTOMATION_CONFIG.simplification,
    mergesSinceLastRun: 5,
    commitsSinceLastRun: 12,
    hoursSinceLastRun: 10,
  });
  assert.equal(due.due, true);
  assert.equal(due.remainingBeforeTrigger, 0);

  const selected = selectSimplifyTargets(
    [
      { path: "a.ts", lineDelta: 50, complexityScore: 10 },
      { path: "b.ts", lineDelta: 20, complexityScore: 18 },
    ],
    1,
  );
  assert.deepEqual(selected.targetPaths, ["b.ts"]);
  assert.deepEqual(selected.skippedPaths, ["a.ts"]);
});
