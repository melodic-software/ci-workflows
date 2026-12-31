import assert from "node:assert/strict";
import test from "node:test";

import { rejectedPaths, VERSION_1, validate } from "#shared/runtime/schema-agreement.fixture.ts";

import { loadConfig } from "./index.ts";

test("the evidence setting has a default that an override replaces", () => {
  assert.deepEqual(loadConfig(VERSION_1).evidence, { retentionDays: 90 });
  assert.deepEqual(loadConfig({ ...VERSION_1, evidence: { retentionDays: 400 } }).evidence, {
    retentionDays: 400,
  });
});

test("the schema and the loader both reject evidence values out of range", () => {
  for (const [key, value] of [
    ["retentionDays", 0],
    ["retentionDays", 401],
    ["retentionDays", 1.5],
  ] as const) {
    const config = { ...VERSION_1, evidence: { [key]: value } };
    assert.equal(validate(config), false, `${key}=${value}`);
    assert.deepEqual(rejectedPaths(config), [`evidence.${key}`]);
  }
});
