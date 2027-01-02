import assert from "node:assert/strict";
import test from "node:test";

import { rejectedPaths, VERSION_1, validate } from "#shared/runtime/schema-agreement.fixture.ts";

import { loadConfig } from "./index.ts";

test("the evidence setting has a default that an override replaces", () => {
  assert.deepEqual(loadConfig(VERSION_1).evidence, {
    retentionDays: 90,
    retentionDaysAfterClose: 7,
  });
  assert.deepEqual(loadConfig({ ...VERSION_1, evidence: { retentionDays: 30 } }).evidence, {
    retentionDays: 30,
    retentionDaysAfterClose: 7,
  });
  for (const retentionDaysAfterClose of [0, 90]) {
    const config = { ...VERSION_1, evidence: { retentionDaysAfterClose } };
    assert.equal(validate(config), true);
    assert.deepEqual(loadConfig(config).evidence, { retentionDays: 90, retentionDaysAfterClose });
  }
});

test("the schema and the loader both reject evidence values out of range", () => {
  for (const [key, value] of [
    ["retentionDays", 0],
    ["retentionDays", 91],
    ["retentionDays", 1.5],
    ["retentionDaysAfterClose", -1],
    ["retentionDaysAfterClose", 91],
    ["retentionDaysAfterClose", 1.5],
  ] as const) {
    const config = { ...VERSION_1, evidence: { [key]: value } };
    assert.equal(validate(config), false, `${key}=${value}`);
    assert.deepEqual(rejectedPaths(config), [`evidence.${key}`]);
  }
});
