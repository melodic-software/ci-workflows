import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_AUTOMATION_FILE,
  DEFAULT_SOURCE_CONTROL_FILE,
  DEFAULT_STANDARDS_REPOSITORY,
  evaluateStandardsOptIn,
  parseStandardsRepository,
  parseStandardsRepositoryFromAutomationJson,
} from "./standards-opt-in.mjs";

test("exports canonical automation.json and legacy source-control defaults", () => {
  assert.equal(DEFAULT_AUTOMATION_FILE, "automation.json");
  assert.equal(DEFAULT_SOURCE_CONTROL_FILE, "docs/conventions/source-control.yaml");
  assert.equal(DEFAULT_STANDARDS_REPOSITORY, "melodic-software/standards");
});

test("parseStandardsRepositoryFromAutomationJson reads the value as it stands and ignores an absent key or malformed input", () => {
  assert.deepEqual(
    parseStandardsRepositoryFromAutomationJson(
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "melodic-software/standards" },
      }),
    ),
    { present: true, value: "melodic-software/standards" },
  );
  assert.deepEqual(
    parseStandardsRepositoryFromAutomationJson(
      `\uFEFF${JSON.stringify({ conventions: { standardsRepository: "none" } })}`,
    ),
    { present: true, value: "none" },
  );
  for (const invalid of [
    null,
    "",
    "   ",
    "{broken",
    "[]",
    JSON.stringify({ schemaVersion: 1 }),
    JSON.stringify({ conventions: {} }),
  ]) {
    assert.deepEqual(parseStandardsRepositoryFromAutomationJson(invalid), {
      present: false,
      value: "",
    });
  }
});

test("a standardsRepository that the schema refuses is no opt-in and no reason to read the YAML file", () => {
  for (const [standardsRepository, configuredValue] of [
    [" melodic-software/standards ", " melodic-software/standards "],
    ["", '""'],
    ["   ", "   "],
    [false, "false"],
    [123, "123"],
    [null, "null"],
  ]) {
    const { optedIn, ...rest } = evaluateStandardsOptIn({
      repository: "melodic-software/demo",
      automationJsonText: JSON.stringify({ conventions: { standardsRepository } }),
      yamlText: "standards_repository: melodic-software/standards\n",
    });
    assert.equal(optedIn, false, configuredValue);
    assert.equal(rest.configuredValue, configuredValue);
  }
});

test("evaluateStandardsOptIn prefers automation.json conventions.standardsRepository over legacy YAML", () => {
  assert.deepEqual(
    evaluateStandardsOptIn({
      repository: "external-org/demo",
      automationJsonText: JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "melodic-software/standards" },
      }),
      yamlText: "standards_repository: none\n",
    }),
    {
      optedIn: true,
      reason: "explicit-opt-in",
      configuredValue: "melodic-software/standards",
    },
  );

  assert.deepEqual(
    evaluateStandardsOptIn({
      repository: "melodic-software/demo",
      automationJsonText: JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "none" },
      }),
      yamlText: "standards_repository: melodic-software/standards\n",
    }),
    {
      optedIn: false,
      reason: "explicit-opt-out",
      configuredValue: "none",
    },
  );

  assert.deepEqual(
    evaluateStandardsOptIn({
      repository: "melodic-software/demo",
      automationJsonText: JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "other-org/standards" },
      }),
      yamlText: "standards_repository: melodic-software/standards\n",
    }),
    {
      optedIn: false,
      reason: "other-repository",
      configuredValue: "other-org/standards",
    },
  );
});

test("evaluateStandardsOptIn falls back to legacy YAML when automation.json omits conventions.standardsRepository", () => {
  assert.deepEqual(
    evaluateStandardsOptIn({
      repository: "external-org/demo",
      automationJsonText: JSON.stringify({ schemaVersion: 1 }),
      yamlText: "standards_repository: melodic-software/standards\n",
    }),
    {
      optedIn: true,
      reason: "explicit-opt-in",
      configuredValue: "melodic-software/standards",
    },
  );

  assert.deepEqual(
    evaluateStandardsOptIn({
      repository: "melodic-software/demo",
      automationJsonText: "{invalid-json",
      yamlText: "standards_repository: false\n",
    }),
    {
      optedIn: false,
      reason: "explicit-opt-out",
      configuredValue: "false",
    },
  );

  assert.deepEqual(parseStandardsRepository("standards_repository: melodic-software/standards\n"), {
    present: true,
    value: "melodic-software/standards",
  });
});
