import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import {
  messagesFor,
  rejectedPaths,
  VERSION_1,
  validate,
} from "#shared/runtime/schema-agreement.fixture.ts";

import {
  DEFAULT_REVIEW_POLICY,
  loadConfig,
  REVIEW_POLICY_NAMES,
  REVIEW_POLICY_RANGES,
} from "./index.ts";

const withPolicy = (reviewPolicy: unknown) => ({ ...VERSION_1, reviewPolicy });
const schema = JSON.parse(
  readFileSync(path.join(findRepoRoot(), "schemas", "v1", "automation.schema.json"), "utf8"),
);
const settings: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  schema.properties.reviewPolicy.properties;

test("the schema, the bounds and review-policy.json name the same values", () => {
  const names = new Set(Object.keys(DEFAULT_REVIEW_POLICY));
  assert.deepEqual(new Set(REVIEW_POLICY_NAMES), names);
  assert.deepEqual(new Set(Object.keys(settings)), names);
});

test("the schema repeats no default, which would be a second place for the number", () => {
  assert.deepEqual(
    Object.keys(settings).filter((name) => "default" in (settings[name] ?? {})),
    [],
  );
});

for (const name of REVIEW_POLICY_NAMES) {
  test(`reviewPolicy.${name}: the schema and the loader agree on the bounds`, () => {
    const { min, max } = REVIEW_POLICY_RANGES[name];
    const isFraction = name === "riskConfidence";
    assert.deepEqual(
      [settings[name]?.minimum, settings[name]?.maximum, settings[name]?.type],
      [min, max, isFraction ? "number" : "integer"],
    );
    for (const value of [min, max, DEFAULT_REVIEW_POLICY[name]]) {
      const document = withPolicy({ [name]: value });
      assert.equal(validate(document), true, JSON.stringify(validate.errors));
      assert.deepEqual(loadConfig({ raw: document }).reviewPolicy, {
        ...DEFAULT_REVIEW_POLICY,
        [name]: value,
      });
    }
    const wrong = [min - 1, max + 1, String(min), null, ...(isFraction ? [] : [min + 0.5])];
    for (const value of wrong) {
      const document = withPolicy({ [name]: value });
      assert.equal(validate(document), false, `${name}=${JSON.stringify(value)}`);
      assert.deepEqual(rejectedPaths(document), [`reviewPolicy.${name}`]);
      assert.match(messagesFor(document).join("\n"), new RegExp(`from ${min} to ${max}`, "u"));
    }
  });
}

test("an unknown value is refused with the names and bounds of the known ones", () => {
  const document = withPolicy({ maxRounds: 2 });
  assert.equal(validate(document), false);
  assert.deepEqual(rejectedPaths(document), ["reviewPolicy.maxRounds"]);
  const [message = ""] = messagesFor(document);
  for (const name of REVIEW_POLICY_NAMES) {
    const { min, max } = REVIEW_POLICY_RANGES[name];
    assert.ok(message.includes(`${name} (${min} to ${max})`), message);
  }
});

test("a block that is no object is refused", () => {
  for (const block of [null, [], 2]) {
    assert.equal(validate(withPolicy(block)), false);
    assert.deepEqual(rejectedPaths(withPolicy(block)), ["reviewPolicy"]);
  }
});

test("without a block every default applies", () => {
  assert.deepEqual(loadConfig({ raw: VERSION_1 }).reviewPolicy, DEFAULT_REVIEW_POLICY);
  assert.deepEqual(loadConfig().reviewPolicy, DEFAULT_REVIEW_POLICY);
});

test("the settings that stood in a stage are refused and name their new place", () => {
  const moved = [
    [{ activeAuthorCooldownMinutes: 0 }, "activeAuthorCooldownMinutes", "authorCooldownMinutes"],
    [
      { incremental: { convergeAfterRound: 3 } },
      "incremental.convergeAfterRound",
      "convergeAfterRound",
    ],
    [
      { semanticClassifier: { confidenceThreshold: 0.8 } },
      "semanticClassifier.confidenceThreshold",
      "riskConfidence",
    ],
  ] as const;
  for (const [entry, setting, name] of moved) {
    for (const [map, document] of [
      ["stages", { ...VERSION_1, stages: { "code-review": entry } }],
      ["execution.stages", { ...VERSION_1, execution: { stages: { "code-review": entry } } }],
    ] as const) {
      assert.equal(validate(document), false, setting);
      assert.deepEqual(rejectedPaths(document), [`${map}.code-review.${setting}`]);
      assert.match(
        messagesFor(document).join("\n"),
        new RegExp(`top-level block reviewPolicy as ${name} \\(`, "u"),
      );
    }
  }
});
