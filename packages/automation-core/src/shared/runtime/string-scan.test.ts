import assert from "node:assert/strict";
import test from "node:test";

import {
  extractDelimitedBlocks,
  extractMarkdownHeading,
  parseMarkdownHeading,
  replaceDelimitedBlocks,
  trimChar,
  trimTrailingChar,
} from "./string-scan.ts";

function assertFast(run: () => void): void {
  const before = process.threadCpuUsage();
  run();
  const { user, system } = process.threadCpuUsage(before);
  assert.ok(user + system < 50_000, `took ${(user + system) / 1000} ms of CPU time`);
}

test("trimTrailingChar and trimChar strip target characters in linear time", () => {
  assert.equal(trimTrailingChar("foo///", "/"), "foo");
  assert.equal(trimTrailingChar("///", "/"), "");
  assert.equal(trimTrailingChar("foo", "/"), "foo");
  assert.equal(trimChar("---hello---", "-"), "hello");
  assert.equal(trimChar("----", "-"), "");
  assert.equal(trimChar("hello", "-"), "hello");

  const huge = `${"\t".repeat(50_000)}x`;
  assertFast(() => assert.equal(trimTrailingChar(huge, "\t"), huge));
});

test("replaceDelimitedBlocks and extractDelimitedBlocks handle closed and unclosed blocks in linear time", () => {
  assert.equal(replaceDelimitedBlocks("a /* b */ c /* d */ e", "/*", "*/", ""), "a  c  e");
  assert.equal(replaceDelimitedBlocks("/*/", "/*", "*/", ""), "/*/");
  assert.equal(
    replaceDelimitedBlocks("a <!-- one --> b <!-- unclosed", "<!--", "-->"),
    "a  b <!-- unclosed",
  );
  const openExpr = "$" + "{{";
  assert.deepEqual(
    extractDelimitedBlocks(`x ${openExpr} a }} y ${openExpr} b }}`, openExpr, "}}"),
    [" a ", " b "],
  );

  const unclosed = "/*a".repeat(20_000);
  assertFast(() => assert.equal(replaceDelimitedBlocks(unclosed, "/*", "*/", ""), unclosed));
});

test("extractMarkdownHeading matches ATX headings within bounds in linear time", () => {
  assert.equal(extractMarkdownHeading("## Summary", 2, 3), "Summary");
  assert.equal(extractMarkdownHeading("###\tDetails  ", 2, 3), "Details");
  assert.equal(extractMarkdownHeading("### Details", 2, 2), null);
  assert.equal(extractMarkdownHeading("##NoSpace", 2, 3), null);
  assert.equal(extractMarkdownHeading("##   ", 2, 3), null);

  const tabs = `##\t${"\t\t".repeat(20_000)}`;
  assertFast(() => assert.equal(extractMarkdownHeading(tabs, 2, 3), null));
});

test("parseMarkdownHeading returns level and strips optional ATX closing hashes in linear time", () => {
  assert.deepEqual(parseMarkdownHeading("## Summary ##", 1, 6), { level: 2, text: "Summary" });
  assert.deepEqual(parseMarkdownHeading("### C#", 1, 6), { level: 3, text: "C#" });
  assert.equal(parseMarkdownHeading("## ###", 1, 6), null);

  const adversarial = `#${" ".repeat(60_000)}\u2028a`;
  assertFast(() =>
    assert.deepEqual(parseMarkdownHeading(adversarial, 1, 6), { level: 1, text: "a" }),
  );
});
