import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import {
  executionStage,
  rejectedPaths,
  validate,
} from "#shared/runtime/schema-agreement.fixture.ts";

import {
  DEFAULT_REVIEW_POLICY,
  DEFAULT_SEMANTIC_CLASSIFIER_CONFIG,
  DEFAULT_STAGE_INCREMENTAL_CONFIG,
} from "./index.ts";

const { authorCooldownMinutes, convergeAfterRound, riskConfidence } = DEFAULT_REVIEW_POLICY;

const STAGE_SETTINGS: Readonly<Record<string, (value: number) => object>> = {
  activeAuthorCooldownMinutes: (value) => ({ activeAuthorCooldownMinutes: value }),
  convergeAfterRound: (value) => ({ incremental: { convergeAfterRound: value } }),
  confidenceThreshold: (value) => ({ semanticClassifier: { confidenceThreshold: value } }),
};

const POLICY_VALUES: Readonly<Record<string, number>> = {
  activeAuthorCooldownMinutes: authorCooldownMinutes,
  convergeAfterRound,
  confidenceThreshold: riskConfidence,
};

test("the schema and the loader accept every value of the review policy that a stage can set", () => {
  for (const [name, stageWith] of Object.entries(STAGE_SETTINGS)) {
    const document = executionStage(stageWith(POLICY_VALUES[name] ?? Number.NaN));
    assert.equal(validate(document), true, `${name}: ${JSON.stringify(validate.errors)}`);
    assert.deepEqual(rejectedPaths(document), [], name);
  }
});

test("the schema repeats no value of the review policy", () => {
  const file = path.join(findRepoRoot(), "schemas", "v1", "automation.schema.json");
  const found = new Set<string>();
  const repeated: string[] = [];
  JSON.parse(readFileSync(file, "utf8"), (key, value) => {
    if (Object.hasOwn(STAGE_SETTINGS, key)) {
      found.add(key);
      if (Object.hasOwn(value, "default")) repeated.push(key);
    }
    return value;
  });
  assert.deepEqual(found, new Set(Object.keys(STAGE_SETTINGS)));
  assert.deepEqual(
    repeated,
    [],
    "Fix: remove `default` from the setting in the schema. Not a fix: the same number in both files.",
  );
});

test("the configuration defaults are the values of the review policy", () => {
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.convergeAfterRound, convergeAfterRound);
  assert.equal(DEFAULT_SEMANTIC_CLASSIFIER_CONFIG.confidenceThreshold, riskConfidence);
});
