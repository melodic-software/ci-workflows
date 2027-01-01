import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeProseBlock, sanitizeProseLine } from "./index.ts";

const ZERO_WIDTH_SPACE = "\u{200B}";

test("only a closing word in front of an issue reference is broken", () => {
  const text =
    "A closed issue starts no build, see #12 and https://example.com/a. It fixes #13, and the fix is closed.";
  const expected = text.replace("fixes #13", `f${ZERO_WIDTH_SPACE}ixes #13`);
  assert.equal(sanitizeProseLine(text), expected);
  assert.equal(sanitizeProseBlock(text), expected);
});

test("every form of a reference breaks the closing word in front of it, and no other", () => {
  for (const claim of [
    "Fixes\n#12",
    "Fixes:\n\n#12",
    "[Fixes](https://example.com) #12",
    "[Fixes][1] #12",
    '[Fixes](a "title") #12',
    "[Fixes](a(b)) #12",
    "Fixes ![](https://example.com/a.png) #12",
    String.raw`Fixes acme\/demo\#12`,
    "Fixes acme/**demo**#12",
  ]) {
    const block = sanitizeProseBlock(`A closed form. ${claim}`);
    assert.match(block, /^A closed form\. /u);
    assert.doesNotMatch(block, /fixes/iu, claim);
  }
});

test("a tag stays only inside text that GitHub shows as code", () => {
  for (const [text, expected] of [
    [String.raw`\`<details>\``, String.raw`\`&lt;details>\``],
    ["a stray ` here\n\n<details>\n\nmore `", "a stray ` here\n\n&lt;details>\n\nmore `"],
    ["``x`` <details> `y`", "``x`` &lt;details> `y`"],
    ["<https://a.b/`>`a`<details>`b`", "&lt;https://a.b/`>`a`<details>`b`"],
    ["`Map<string>` and ``a ` <b>``", "`Map<string>` and ``a ` <b>``"],
  ] as const) {
    assert.equal(sanitizeProseBlock(text), expected);
  }
});

test("a line of dashes, also a single one, never turns the line above it into a heading", () => {
  for (const underline of ["-", "- ", "  -", "--", "==="]) {
    assert.equal(sanitizeProseBlock(`Text\n${underline}\nmore`), "Text\n\nmore", underline);
  }
  assert.equal(sanitizeProseBlock("- one\n- two"), "- one\n- two");
});

test("a rule, a fence or a heading that appears only after the line is cleaned is handled like a plain one", () => {
  for (const [line, expected] of [
    ["\u{2014}", ""],
    ["\u{2014}\u{2014}\u{2014}", ""],
    ["\u{A0}```", ""],
    ["\u{3000}~~~ text", ""],
    ["\u{202E}---", ""],
    ["- ```", ""],
    ["\u{A0}# Heading", "**Heading**"],
  ] as const) {
    assert.equal(
      sanitizeProseBlock(`Text\n${line}\nmore`),
      `Text\n${expected}\nmore`,
      JSON.stringify(line),
    );
  }
});

test("a block keeps its paragraphs and lists and cannot change the document around it", () => {
  const text = [
    "First paragraph.",
    "",
    "",
    "",
    "## Verification",
    "",
    "- one",
    "  - two <details>",
    "1. three",
    "",
    "```sh",
    "npm test",
    "",
    "Text under a rule",
    "---",
    "<!-- hidden",
    "<https://example.com/a> and `Map<string>`",
  ].join("\r\n");
  assert.equal(
    sanitizeProseBlock(text),
    [
      "First paragraph.",
      "",
      "**Verification**",
      "",
      "- one",
      "  - two &lt;details>",
      "1. three",
      "",
      "npm test",
      "",
      "Text under a rule",
      "",
      "&lt;!-- hidden",
      "<https://example.com/a> and `Map<string>`",
    ].join("\n"),
  );
});
