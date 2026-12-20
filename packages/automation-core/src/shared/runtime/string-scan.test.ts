import assert from "node:assert/strict";
import test from "node:test";

import {
  extractDelimitedBlocks,
  extractMarkdownHeading,
  replaceDelimitedBlocks,
  trimChar,
  trimTrailingChar,
} from "./string-scan.ts";

test("trimTrailingChar and trimChar strip target characters in linear time", () => {
  assert.equal(trimTrailingChar("foo///", "/"), "foo");
  assert.equal(trimTrailingChar("///", "/"), "");
  assert.equal(trimTrailingChar("foo", "/"), "foo");
  assert.equal(trimChar("---hello---", "-"), "hello");
  assert.equal(trimChar("----", "-"), "");
  assert.equal(trimChar("hello", "-"), "hello");

  const huge = `${"\t".repeat(50_000)}x`;
  const started = performance.now();
  assert.equal(trimTrailingChar(huge, "\t"), huge);
  assert.ok(performance.now() - started < 50);
});

test("replaceDelimitedBlocks and extractDelimitedBlocks handle closed and unclosed blocks in linear time", () => {
  assert.equal(
    replaceDelimitedBlocks("a /* b */ c /* d */ e", "/*", "*/", ""),
    "a  c  e",
  );
  assert.equal(replaceDelimitedBlocks("/*/", "/*", "*/", ""), "/*/");
  assert.equal(
    replaceDelimitedBlocks("a <!-- one --> b <!-- unclosed", "<!--", "-->"),
    "a  b <!-- unclosed",
  );
  const openExpr = "$" + "{{";
  assert.deepEqual(
    extractDelimitedBlocks(
      `x ${openExpr} a }} y ${openExpr} b }}`,
      openExpr,
      "}}",
    ),
    [" a ", " b "],
  );

  const unclosed = "/*a".repeat(20_000);
  const started = performance.now();
  assert.equal(replaceDelimitedBlocks(unclosed, "/*", "*/", ""), unclosed);
  assert.ok(performance.now() - started < 50);
});

test("extractMarkdownHeading matches ATX headings within bounds in linear time", () => {
  assert.equal(extractMarkdownHeading("## Summary", 2, 3), "Summary");
  assert.equal(extractMarkdownHeading("###\tDetails  ", 2, 3), "Details");
  assert.equal(extractMarkdownHeading("### Details", 2, 2), null);
  assert.equal(extractMarkdownHeading("##NoSpace", 2, 3), null);
  assert.equal(extractMarkdownHeading("##   ", 2, 3), null);

  const tabs = `##\t${"\t\t".repeat(20_000)}`;
  const started = performance.now();
  assert.equal(extractMarkdownHeading(tabs, 2, 3), null);
  assert.ok(performance.now() - started < 50);
});
