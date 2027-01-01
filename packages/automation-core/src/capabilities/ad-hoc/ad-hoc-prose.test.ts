import assert from "node:assert/strict";
import test from "node:test";

import { safeProseBlock, shortenText } from "./ad-hoc-prose.ts";

test("a closing word in front of a long run of tabs is read in linear time", () => {
  const start = performance.now();
  safeProseBlock(`fix${"\t".repeat(100_000)}end`);
  assert.ok(performance.now() - start < 1000);
});

test("a text without a space keeps its start when it is shortened", () => {
  assert.equal(shortenText("a".repeat(400), 300, " (shortened)"), `${"a".repeat(288)} (shortened)`);
  assert.equal(shortenText("one two three", 11, "..."), "one two...");
});
