import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseVerdictComment } from "./verdict-schema.mjs";

const MARKER = "<!-- automation-review-pull-request -->";
const comment = (meta) => `${MARKER}\n<!-- automation-review-pull-request:v1 ${meta} -->\ntext`;

describe("the verdict comment", () => {
  test("gives its values", () => {
    assert.deepEqual(parseVerdictComment(comment("outcome=hold release=offered")), {
      meta: { outcome: "hold", release: "offered" },
    });
  });

  test("is not found in another comment", () => {
    assert.equal(parseVerdictComment("outcome=pass"), null);
  });

  for (const [name, body] of [
    ["a key stands twice", comment("release=offered release=accepted")],
    ["a value is missing", comment("outcome=")],
    ["a word is no pair", comment("outcome=pass accepted")],
    ["the second line has another form", `${MARKER}\noutcome=pass`],
  ]) {
    test(`is refused when ${name}`, () => {
      assert.deepEqual(parseVerdictComment(body), { error: "tampered" });
    });
  }
});
