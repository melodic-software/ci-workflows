import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { parseScopeKnowledgeBase } from "#shared/runtime/index.ts";
import {
  aggregateBufferedFindings,
  evaluateConwipReplenishment,
} from "./index.ts";

test("conwip replenishment triggers at lowWater and honors highWater cap", () => {
  const decision = evaluateConwipReplenishment({
    openWorkPullRequests: 1,
    readyWorkItemsCount: 5,
    policy: DEFAULT_AUTOMATION_CONFIG.workAdmission,
  });
  assert.equal(decision.shouldReplenish, true);
  assert.equal(decision.targetSlotsToFill, 2);

  const full = evaluateConwipReplenishment({
    openWorkPullRequests: 3,
    readyWorkItemsCount: 5,
    policy: DEFAULT_AUTOMATION_CONFIG.workAdmission,
  });
  assert.equal(full.shouldReplenish, false);
});

test("aggregateBufferedFindings deduplicates and filters out-of-scope matches", () => {
  const kb = parseScopeKnowledgeBase(
    "## Legacy Shim\nIgnore `packages/factory-core/**`.",
  );
  const result = aggregateBufferedFindings(
    [
      {
        title: "Unused export",
        summary: "Unused symbol",
        severity: "low",
        path: "packages/automation-core/src/a.ts",
        sourceCapability: "code-tidying",
      },
      {
        title: "Unused export",
        summary: "Unused symbol",
        severity: "low",
        path: "packages/automation-core/src/a.ts",
        sourceCapability: "code-tidying",
      },
      {
        title: "Legacy module warning",
        summary: "Inside frozen legacy package",
        severity: "medium",
        path: "packages/factory-core/src/index.mjs",
        sourceCapability: "architecture-scanning",
      },
    ],
    kb,
  );
  assert.equal(result.admittedFindings.length, 1);
  assert.equal(result.admittedFindings[0]?.occurrenceCount, 2);
  assert.equal(result.deduplicatedCount, 1);
  assert.equal(result.deferredOutOfScopeCount, 1);
});
