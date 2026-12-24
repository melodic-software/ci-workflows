import assert from "node:assert/strict";
import { test } from "node:test";

import { patternsInside, settingsInside } from "./tools/knip-inherited-config.mjs";

test("path patterns are kept relative to the nested folder or dropped", () => {
  for (const [pattern, inside] of [
    ["a/b/lib.mjs", ["lib.mjs"]],
    ["./a/b/lib.mjs", ["lib.mjs"]],
    ["!a/*/fixtures/**", ["!fixtures/**"]],
    ["{a,x}/b/{one/two,three}.mjs", ["one/two.mjs", "three.mjs"]],
    ["{a/b/tools,scripts}/*.mjs", ["tools/*.mjs"]],
    ["{a/{b,c}/x,d}.mjs", ["x.mjs"]],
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

test("plugin settings, path aliases and allowed cycles point at the nested folder", () => {
  const settings = {
    ignoreDependencies: ["one/x"],
    rules: { files: "error" },
    jest: false,
    vitest: { config: "one/vitest.config.ts", entry: ["one/e2e/**/*.ts", "src/**/*.test.ts"] },
    playwright: ["src/playwright.config.ts"],
    eslint: { entry: ["src/eslint.js"] },
    paths: { "@one/*": ["./one/*"], "@lib": ["lib/index.ts"] },
    cycles: { dynamicImports: true, allow: [["one/a.ts", "lib/b.ts"]] },
  };
  const { ignore, ignoreFiles, ignoreIssues, ...inside } = settingsInside(settings, "one");
  assert.deepEqual(inside, {
    ignoreDependencies: ["one/x"],
    rules: { files: "error" },
    jest: false,
    vitest: { config: ["vitest.config.ts"], entry: ["e2e/**/*.ts"] },
    paths: { "@one/*": ["*"], "@lib": ["../lib/index.ts"] },
    cycles: { dynamicImports: true, allow: [["a.ts", "../lib/b.ts"]] },
  });
});
