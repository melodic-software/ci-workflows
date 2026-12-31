import assert from "node:assert/strict";
import test from "node:test";

import { rejectedPaths, VERSION_1, validate } from "#shared/runtime/schema-agreement.fixture.ts";

import { loadConfig } from "./index.ts";

test("evidence settings have defaults that an override replaces one by one", () => {
  assert.deepEqual(loadConfig(VERSION_1).evidence, { retentionDays: 90, gracePeriodDays: 7 });
  assert.deepEqual(loadConfig({ ...VERSION_1, evidence: { retentionDays: 400 } }).evidence, {
    retentionDays: 400,
    gracePeriodDays: 7,
  });
  assert.deepEqual(loadConfig({ ...VERSION_1, evidence: { gracePeriodDays: 0 } }).evidence, {
    retentionDays: 90,
    gracePeriodDays: 0,
  });
});

test("the schema and the loader both reject evidence values out of range", () => {
  for (const [key, value] of [
    ["retentionDays", 0],
    ["retentionDays", 401],
    ["retentionDays", 1.5],
    ["gracePeriodDays", -1],
    ["gracePeriodDays", 91],
  ] as const) {
    const config = { ...VERSION_1, evidence: { [key]: value } };
    assert.equal(validate(config), false, `${key}=${value}`);
    assert.deepEqual(rejectedPaths(config), [`evidence.${key}`]);
  }
});
