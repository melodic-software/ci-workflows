import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { compileSchemaFromFile } from "#shared/runtime/index.ts";
import {
  DEFAULT_POLICY_CASCADE_CONFIG,
  DEFAULT_SEMANTIC_CLASSIFIER_CONFIG,
  DEFAULT_STAGE_INCREMENTAL_CONFIG,
  loadConfigStrict,
} from "./index.ts";

test("DEFAULT_STAGE_INCREMENTAL_CONFIG defaults enabled=true with per-repo opt-out, and policyCascade + semanticClassifier validate against schema", () => {
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.enabled, true);
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.partitionCache, true);
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.convergeAfterRound, 2);
  assert.equal(DEFAULT_POLICY_CASCADE_CONFIG.enabled, true);
  assert.equal(DEFAULT_SEMANTIC_CLASSIFIER_CONFIG.mode, "advisory");

  let repoRoot = import.meta.dirname;
  while (
    repoRoot !== path.dirname(repoRoot) &&
    !existsSync(path.join(repoRoot, "schemas/v1/automation.schema.json"))
  ) {
    repoRoot = path.dirname(repoRoot);
  }
  const validate = compileSchemaFromFile(
    path.join(repoRoot, "schemas/v1/automation.schema.json"),
  );

  const doc = {
    schemaVersion: 1,
    policyCascade: {
      enabled: true,
      repoPolicyPath: "docs/review/policy.md",
      nestedFilename: "REVIEW-POLICY.md",
      failClosedOnSelfEdit: true,
      breakGlassLabels: ["break-glass", "auto-revert"],
    },
    stages: {
      "code-review": {
        incremental: { enabled: false },
      },
      "merge-risk": {
        enabled: true,
        mode: "tiered",
        semanticClassifier: {
          enabled: true,
          mode: "advisory",
          confidenceThreshold: 0.75,
          allowScopeDeltaCarryForward: true,
        },
      },
    },
  };
  assert.equal(validate(doc), true, JSON.stringify(validate.errors));

  const parsed = loadConfigStrict(doc);
  assert.equal(parsed.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(parsed.policyCascade?.failClosedOnSelfEdit, true);
  assert.equal(
    parsed.stages["merge-risk"]?.semanticClassifier?.mode,
    "advisory",
  );
  assert.equal(
    parsed.stages["merge-risk"]?.semanticClassifier?.confidenceThreshold,
    0.75,
  );

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        stages: {
          "merge-risk": {
            semanticClassifier: { mode: "invalid-mode" },
          },
        },
      }),
    /semanticClassifier\.mode/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        policyCascade: { unknownKnob: true },
      }),
    /policyCascade\.unknownKnob/u,
  );
});
