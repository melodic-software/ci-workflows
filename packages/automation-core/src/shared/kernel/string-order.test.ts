import assert from "node:assert/strict";
import { test } from "node:test";

import { compareCodeUnits } from "./string-order.ts";

test("compareCodeUnits orders by UTF-16 code unit, so persisted digests do not depend on a locale", () => {
  assert.deepEqual(["\u{1F600}", "\uFF5E", "b", "\u00E9", "a", "B", "a"].sort(compareCodeUnits), [
    "B",
    "a",
    "a",
    "b",
    "\u00E9",
    "\u{1F600}",
    "\uFF5E",
  ]);
});
