import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeConfigPath } from "./base-document.ts";

test("a config path is written the way git lists it", () => {
  for (const [rawPath, expected] of [
    ["./a.json", "a.json"],
    ["a//b.json", "a/b.json"],
    [".\\custom\\automation.json", "custom/automation.json"],
    ["  automation.json  ", "automation.json"],
    ["", ""],
  ] as const) {
    assert.equal(normalizeConfigPath(rawPath), expected);
  }
});

test("a config path that names no file in the repository is rejected", () => {
  for (const rawPath of [
    "/abs.json",
    "..\\x.json",
    "a/../../x.json",
    ".",
    "custom/",
  ]) {
    assert.throws(
      () => normalizeConfigPath(rawPath),
      /must be a repository-relative path to a file/u,
      rawPath,
    );
  }
});
