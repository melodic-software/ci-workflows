import assert from "node:assert/strict";
import { test } from "node:test";

import { verifyBannerOnlyCopyContent } from "./diff-banner.ts";

const SOURCE = "lib/source.txt";
const isCopy = (copy: string, canonical: string, source = SOURCE) =>
  verifyBannerOnlyCopyContent(copy, canonical, source);

test("a copy with a block banner matches only its own source and text", () => {
  const css = `/* GENERATED from ${SOURCE} by build */\n`;
  assert.equal(isCopy(`${css}a {}\n`, "a {}\n"), true);
  assert.equal(isCopy(`${css}b {}\n`, "a {}\n"), false);
  assert.equal(isCopy(`${css}\na {}\n`, "a {}\n"), false);
  assert.equal(isCopy(`${css}a {}\n`, "a {}\n", "lib/other.txt"), false);
});

test("a copy with an HTML banner may have one blank line after it", () => {
  const html = `<!-- GENERATED from ${SOURCE} by build -->\n`;
  assert.equal(isCopy(`${html}# Title\n`, "# Title\n"), true);
  assert.equal(isCopy(`${html}\n# Title\n`, "# Title\n"), true);
  assert.equal(isCopy(`${html}\n\n# Title\n`, "# Title\n"), false);
  assert.equal(isCopy(`${html}# Other\n`, "# Title\n"), false);
  assert.equal(isCopy(`${html}# Title\n`, "# Title\n", "lib/other.txt"), false);
  assert.equal(
    isCopy(`---\nname: x\n---\n${html}\n# Title\n`, "---\nname: x\n---\n# Title\n"),
    true,
  );
});

test("a line banner has at most four lines with the same prefix", () => {
  const banner = `# GENERATED from ${SOURCE} by build\n`;
  const more = "# more\n";
  assert.equal(isCopy(`${banner}a = 1\n`, "a = 1\n"), true);
  assert.equal(isCopy(`${banner}${more.repeat(3)}a = 1\n`, "a = 1\n"), true);
  assert.equal(isCopy(`${banner}${more.repeat(4)}a = 1\n`, "a = 1\n"), false);
  assert.equal(isCopy(`${banner}b = 1\na = 1\n`, "a = 1\n"), false);
  assert.equal(isCopy(`${banner}# last`, "text"), false);
});

test("text without a banner, an empty copy and an unsafe source never match", () => {
  assert.equal(isCopy("a = 1\n", "a = 1\n"), false);
  assert.equal(isCopy("", ""), false);
  for (const source of ["", "/lib/source.txt", "lib/../source.txt", "lib\\source.txt"]) {
    assert.equal(isCopy(`# GENERATED from ${source} by build\nx\n`, "x\n", source), false);
  }
});
