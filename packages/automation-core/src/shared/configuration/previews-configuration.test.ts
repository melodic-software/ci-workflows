import assert from "node:assert/strict";
import test from "node:test";

import { rejectedPaths, VERSION_1, validate } from "#shared/runtime/schema-agreement.fixture.ts";

import { loadConfig } from "./index.ts";

test("the previews setting has a default that an override replaces", () => {
  assert.deepEqual(loadConfig(VERSION_1).previews, { retentionDaysAfterClose: 1 });
  for (const retentionDaysAfterClose of [0, 90]) {
    const config = { ...VERSION_1, previews: { retentionDaysAfterClose } };
    assert.equal(validate(config), true);
    assert.deepEqual(loadConfig(config).previews, { retentionDaysAfterClose });
  }
});

test("the schema and the loader both reject previews values out of range", () => {
  for (const value of [-1, 91, 1.5]) {
    const config = { ...VERSION_1, previews: { retentionDaysAfterClose: value } };
    assert.equal(validate(config), false, String(value));
    assert.deepEqual(rejectedPaths(config), ["previews.retentionDaysAfterClose"]);
  }
});
