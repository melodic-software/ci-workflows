import assert from "node:assert/strict";
import { test } from "node:test";

import { detectAdvisoryClones } from "./clone-sensor.ts";

const SHARED_LINES = [
  "function total(items) {",
  "  let sum = 0;",
  "  for (const item of items) {",
  "    if (item.price > 0) {",
  "      sum = sum + item.price * item.count;",
  "    }",
  "  }",
];

const detect = (left: readonly string[], right: readonly string[]) =>
  detectAdvisoryClones(
    [
      { path: "src/left.ts", content: left.join("\n") },
      { path: "src/right.ts", content: right.join("\n") },
    ],
    { minTokens: 30, minLines: 4 },
  ).clones;

const measure = (leftEnd: string, rightEnd: string) =>
  detect([...SHARED_LINES, leftEnd], [...SHARED_LINES, rightEnd])[0]?.tokenCount ?? 0;

test("a renamed copy is found up to the first token that differs", () => {
  const renamed = SHARED_LINES.map((line) =>
    line.replaceAll("item", "entry").replaceAll("sum", "result"),
  );
  assert.equal(detect(SHARED_LINES, renamed).length, 1);

  const same = measure("  return sum;", "  return sum;");
  assert.equal(measure("  return sum;", "  return items;"), same - 2, "another known name");
  assert.equal(measure("  return sum;", "  return other;"), same - 2, "a known and a new name");
  assert.equal(measure("  return sum;", "  throw sum;"), same - 3, "another keyword");
  assert.equal(measure("  return sum;", "  return 0;"), same - 2, "another kind of token");
});
