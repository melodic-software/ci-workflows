import assert from "node:assert/strict";
import { test } from "node:test";

import {
  loadConfigStrict,
  resolveSemanticClassifierConfig,
  resolveSemanticClassifierMode,
} from "./index.ts";

test("an enabled merge-risk classifier defaults to enforcing mode", () => {
  const config = loadConfigStrict({
    schemaVersion: 1,
    stages: { "merge-risk": { semanticClassifier: { enabled: true } } },
  });
  assert.equal(resolveSemanticClassifierConfig(config)?.mode, "enforcing");
});

test("only a valid mode switches the hold of the merge-risk classifier off", () => {
  const modes = ["off", "advisory", "enforcing", "Advisory", "", undefined, null];
  assert.deepEqual(modes.map(resolveSemanticClassifierMode), [
    "off",
    "advisory",
    ...Array.from({ length: 5 }, () => "enforcing"),
  ]);
});

test("resolveSemanticClassifierConfig resolves semanticClassifier consistently from stages or execution.stages", () => {
  const fromStagesOnly = loadConfigStrict({
    schemaVersion: 1,
    stages: { "merge-risk": { semanticClassifier: { enabled: true, mode: "advisory" } } },
  });
  assert.equal(resolveSemanticClassifierConfig(fromStagesOnly)?.mode, "advisory");

  const fromExecutionOnly = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: { "merge-risk": { semanticClassifier: { enabled: true, mode: "enforcing" } } },
    },
  });
  assert.equal(resolveSemanticClassifierConfig(fromExecutionOnly)?.mode, "enforcing");

  const resolvedDirect = resolveSemanticClassifierConfig({
    stages: {
      "merge-risk": {
        semanticClassifier: { enabled: true, mode: "advisory", allowScopeDeltaCarryForward: true },
      },
    },
    execution: {
      stages: {
        "merge-risk": {
          semanticClassifier: {
            enabled: true,
            mode: "enforcing",
            allowScopeDeltaCarryForward: true,
          },
        },
      },
    },
  });
  assert.equal(resolvedDirect?.mode, "enforcing");
});
