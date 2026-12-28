import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfigStrict, resolveSemanticClassifierConfig } from "./index.ts";

test("policy cascade defaults to enabled and fails closed on self-edits", () => {
  const defaults = loadConfigStrict({ schemaVersion: 1 }).policyCascade;
  assert.equal(defaults?.enabled, true);
  assert.equal(defaults?.failClosedOnSelfEdit, true);

  const overridden = loadConfigStrict({
    schemaVersion: 1,
    policyCascade: { failClosedOnSelfEdit: false },
  }).policyCascade;
  assert.equal(overridden?.enabled, true);
  assert.equal(overridden?.failClosedOnSelfEdit, false);
});

test("an enabled merge-risk classifier defaults to advisory mode", () => {
  const config = loadConfigStrict({
    schemaVersion: 1,
    stages: { "merge-risk": { semanticClassifier: { enabled: true } } },
  });
  assert.equal(resolveSemanticClassifierConfig(config)?.mode, "advisory");
});

test("resolveSemanticClassifierConfig resolves semanticClassifier consistently from stages or execution.stages", () => {
  const fromStagesOnly = loadConfigStrict({
    schemaVersion: 1,
    stages: {
      "merge-risk": {
        semanticClassifier: {
          enabled: true,
          mode: "advisory",
          confidenceThreshold: 0.72,
        },
      },
    },
  });
  assert.equal(resolveSemanticClassifierConfig(fromStagesOnly)?.mode, "advisory");
  assert.equal(resolveSemanticClassifierConfig(fromStagesOnly)?.confidenceThreshold, 0.72);

  const fromExecutionOnly = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        "merge-risk": {
          semanticClassifier: {
            enabled: true,
            mode: "enforcing",
            confidenceThreshold: 0.85,
          },
        },
      },
    },
  });
  assert.equal(resolveSemanticClassifierConfig(fromExecutionOnly)?.mode, "enforcing");
  assert.equal(resolveSemanticClassifierConfig(fromExecutionOnly)?.confidenceThreshold, 0.85);

  const resolvedDirect = resolveSemanticClassifierConfig({
    stages: {
      "merge-risk": {
        semanticClassifier: {
          enabled: true,
          mode: "advisory",
          confidenceThreshold: 0.7,
          allowScopeDeltaCarryForward: true,
        },
      },
    },
    execution: {
      stages: {
        "merge-risk": {
          semanticClassifier: {
            enabled: true,
            mode: "enforcing",
            confidenceThreshold: 0.9,
            allowScopeDeltaCarryForward: true,
          },
        },
      },
    },
  });
  assert.equal(resolvedDirect?.mode, "enforcing");
  assert.equal(resolvedDirect?.confidenceThreshold, 0.9);
});
