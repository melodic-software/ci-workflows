import assert from "node:assert/strict";
import { test } from "node:test";

import { assertValidJsonPayload } from "./tools/npm-provisioner.mjs";

test("a scanner report is accepted as JSON, also after leading text", () => {
  for (const text of ['{"a": 1}', 'note\n{"a": 1}\n']) {
    assert.doesNotThrow(() => assertValidJsonPayload("demo", text, "object"), text);
  }
  assert.doesNotThrow(() => assertValidJsonPayload("demo", "note [1]", "array"));
});

for (const text of ["no json", "{broken", "note {broken", '{"a": 1} trailing']) {
  test(`${JSON.stringify(text)} is malformed JSON output`, () => {
    assert.throws(() => assertValidJsonPayload("demo", text, "object"), {
      message: "demo produced malformed JSON output",
    });
  });
}

for (const [text, kind] of [
  ["[]", "object"],
  ["{}", "array"],
  ["null", "object"],
  ["1", "array"],
]) {
  test(`${text} is not accepted as ${kind}`, () => {
    assert.throws(() => assertValidJsonPayload("demo", text, kind), {
      message: "demo produced unexpected JSON root type",
    });
  });
}
