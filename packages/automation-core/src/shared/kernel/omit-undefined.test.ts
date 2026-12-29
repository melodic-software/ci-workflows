import assert from "node:assert/strict";
import { test } from "node:test";

import { omitUndefined } from "./omit-undefined.ts";

test("omitUndefined drops only undefined values and keeps the key order", () => {
  const kept = omitUndefined({ first: null, gone: undefined, second: 0, third: "", fourth: false });
  assert.deepEqual(Object.entries(kept), [
    ["first", null],
    ["second", 0],
    ["third", ""],
    ["fourth", false],
  ]);
});
