import assert from "node:assert/strict";
import { test } from "node:test";

import { patternsInside, settingsInside } from "./tools/knip-inherited-config.mjs";

test("path patterns are kept relative to the nested folder or dropped", () => {
  for (const [pattern, inside] of [
    ["a/b/lib.mjs", ["lib.mjs"]],
    ["./a/b/lib.mjs", ["lib.mjs"]],
    ["!a/*/fixtures/**", ["!fixtures/**"]],
    ["{a,x}/b/{one/two,three}.mjs", ["{one/two,three}.mjs"]],
    ["**/*.mjs", ["**/*.mjs"]],
    ["a/**", ["**"]],
    ["**/b/lib.mjs!", ["lib.mjs!", "**/b/lib.mjs!"]],
    ["a/b", []],
    ["*.mjs", []],
    ["x/b/lib.mjs", []],
  ]) {
    assert.deepEqual(patternsInside(pattern, "a/b"), inside, pattern);
  }
});

test("a project that only excludes files of the nested folder still covers the rest of it", () => {
  const settings = {
    entry: ["!one/x.mjs"],
    project: ["src/**", "!**/old/**"],
    ignoreBinaries: ["go"],
  };
  const { entry, project, ignoreBinaries } = settingsInside(settings, "one");
  assert.deepEqual(
    { entry, project, ignoreBinaries },
    { entry: undefined, project: ["**", "!**/old/**"], ignoreBinaries: ["go"] },
  );
});
