import assert from "node:assert/strict";
import { test } from "node:test";

import { isPlainObject } from "./plain-object.ts";

test("isPlainObject accepts record objects and rejects primitives, null, and arrays", () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ key: "value" }), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(undefined), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(["a"]), false);
  assert.equal(isPlainObject("text"), false);
  assert.equal(isPlainObject(42), false);
  assert.equal(isPlainObject(true), false);
});
