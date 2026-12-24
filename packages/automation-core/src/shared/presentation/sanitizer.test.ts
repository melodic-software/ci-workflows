import assert from "node:assert/strict";
import test from "node:test";

import {
  escapeHtmlAngles,
  escapeMarkdownTableCell,
  escapePlainText,
  neutralizeHtmlComments,
  neutralizeMentions,
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeLinkUrl,
  sanitizeMultilineText,
  sanitizePlainTitle,
  stripBiDiControlChars,
  stripCodeFences,
  visibleProse,
  visibleText,
} from "./index.ts";

test("sanitizer escapes mentions, dashes, BiDi controls, HTML comments, and table pipes cleanly", () => {
  const dirty = `Hi @alice\u202E \u2014 <!-- secret -->\nsecond line`;
  assert.equal(stripBiDiControlChars("a\u200Bb\u202Ec\uFEFFd"), "abcd");
  assert.equal(normalizeEmDashes("a\u2014b"), "a-b");
  assert.equal(neutralizeMentions("ping @bob foo@bar"), "ping @\u200Bbob foo@\u200Bbar");
  assert.equal(neutralizeHtmlComments("<!-- x -->"), "&lt;!-- x --&gt;");
  assert.equal(escapeHtmlAngles("<script>"), "&lt;script&gt;");
  assert.equal(
    escapePlainText("a\u200b & <b> \\ `c` ~~~ \u2014 d"),
    "a &amp; &lt;b&gt; \\\\ \\`c\\` \\~\\~\\~ - d",
  );
  assert.equal(escapePlainText("Bearer abc~def\u200bghijklmnopqrstu"), "Bearer [REDACTED]");
  assert.equal(escapePlainText("Bearer ab\u2014cd~efghijklmnop"), "Bearer [REDACTED]");

  const inline = sanitizeInlineText(dirty);
  assert.ok(inline.includes("@\u200Balice"));
  assert.ok(!inline.includes("\u202E"));
  assert.ok(!inline.includes("\u2014"));
  assert.ok(!inline.includes("<!--"));
  assert.ok(!inline.includes("\n"));

  const cell = escapeMarkdownTableCell("col | val\u20141\nnext");
  assert.equal(cell, "col \\| val-1 next");

  assert.equal(sanitizeMultilineText("0123456789", 7), "0123...");
  assert.equal(
    sanitizeLinkUrl("https://github.com/org/repo/actions/runs/1"),
    "https://github.com/org/repo/actions/runs/1",
  );
  assert.equal(sanitizeLinkUrl("javascript:alert(1)"), undefined);
});

test("single-line slots collapse every Markdown line ending, including a lone carriage return", () => {
  assert.equal(sanitizeInlineText("a\r## b"), "a ## b");
  assert.equal(sanitizePlainTitle("a\rb"), "a b");
  assert.equal(escapeMarkdownTableCell("a\r| b"), "a \\| b");
  assert.equal(sanitizeInlineText("a\r\nb\n\nc\r\n\r\nd"), "a b c  d");
});

test("visibleText and stripCodeFences operate independently", () => {
  const md = [
    "Intro text",
    "<!-- hidden comment -->",
    "```ts",
    "## Not a heading",
    "Fixes #999",
    "```",
    "Visible text",
  ].join("\n");

  const withoutComments = visibleText(md);
  assert.ok(!withoutComments.includes("hidden comment"));
  assert.ok(withoutComments.includes("Fixes #999"));

  const withoutFences = stripCodeFences(withoutComments);
  assert.ok(!withoutFences.includes("Fixes #999"));
  assert.ok(withoutFences.includes("Visible text"));
});

test("visibleText keeps comment markers in code only until the block that holds the code ends", () => {
  const cases: readonly (readonly [name: string, markdown: string, visible: string])[] = [
    ["quote", "> ```\n> <!-- shown -->\n<!-- hidden -->after", "> ```\n> <!-- shown -->\nafter"],
    ["item", "- ```\n  <!-- shown -->\n\n<!-- hidden -->after", "- ```\n  <!-- shown -->\n\nafter"],
    [
      "later line of an item",
      "1. a\n\n   ~~~\n   <!-- shown -->\n<!-- hidden -->after",
      "1. a\n\n   ~~~\n   <!-- shown -->\nafter",
    ],
    [
      "item after a lazy line",
      "- a\nlazy\n  ```\n  <!-- shown -->\n<!-- hidden -->after",
      "- a\nlazy\n  ```\n  <!-- shown -->\nafter",
    ],
    [
      "item in a quote",
      "> - ```\n>   <!-- shown -->\n>\n> <!-- hidden -->after",
      "> - ```\n>   <!-- shown -->\n>\n> after",
    ],
    [
      "Windows line ends",
      "> ```\r\n> <!-- shown -->\r\n<!-- hidden -->after",
      "> ```\r\n> <!-- shown -->\r\nafter",
    ],
    [
      "fence that follows a quote",
      "> a\n```\n<!-- shown -->\n```\n<!-- hidden -->after",
      "> a\n```\n<!-- shown -->\n```\nafter",
    ],
    [
      "blank line in an item",
      "- ```\n  a\n\n  <!-- shown -->\n  ```\n<!-- hidden -->after",
      "- ```\n  a\n\n  <!-- shown -->\n  ```\nafter",
    ],
    ["fence in a comment", "<!--\n```\n-->a <!-- hidden -->after", "a after"],
    [
      "open fence outside a block",
      "```\n<!-- shown -->\n\n<!-- shown -->",
      "```\n<!-- shown -->\n\n<!-- shown -->",
    ],
    ["fence closed after a lone CR", "~~~\r~~~\n<!-- hidden -->after", "~~~\r~~~\nafter"],
    [
      "fence opened after a lone CR",
      "text\r~~~\n<!-- shown -->\n~~~",
      "text\r~~~\n<!-- shown -->\n~~~",
    ],
    ["marker that ends its line", "-\n  ```\n<!-- hidden -->after", "-\n  ```\nafter"],
    ["number that ends its line", "1.\n   ```\n<!-- hidden -->after", "1.\n   ```\nafter"],
    [
      "blank line after an empty item",
      "-\n\n  ```\n<!-- shown -->\n  ```",
      "-\n\n  ```\n<!-- shown -->\n  ```",
    ],
    [
      "spaced thematic break",
      "- - -\n  ```\n<!-- shown -->\n  ```\nend",
      "- - -\n  ```\n<!-- shown -->\n  ```\nend",
    ],
    [
      "heading in an item",
      "- # h\ntext\n  ```\n<!-- shown -->\n  ```\n<!-- hidden -->after",
      "- # h\ntext\n  ```\n<!-- shown -->\n  ```\nafter",
    ],
    ["unequal backtick runs", "`` <!-- hidden --> ` after", "``  ` after"],
    ["equal backtick runs", "`` ` <!-- shown --> `` after", "`` ` <!-- shown --> `` after"],
    ["code span over two lines", "`a\nb` <!-- hidden --> `c`", "`a\nb`  `c`"],
    [
      "code span in the paragraph after open backticks",
      "`a\n\n`<!-- shown -->`",
      "`a\n\n`<!-- shown -->`",
    ],
    [
      "fence deeper than any real nesting",
      `${"- ".repeat(40)}\`\`\`\n${" ".repeat(80)}<!-- hidden -->after`,
      `${"- ".repeat(40)}\`\`\`\n${" ".repeat(80)}after`,
    ],
  ];
  for (const [name, markdown, visible] of cases) {
    assert.equal(visibleText(markdown), visible, name);
  }
});

test("visibleProse drops comments and code but keeps the text around them", () => {
  assert.equal(visibleProse("a <!-- b -->c\n```\nd\n```\n- ~~~\n  e\nf"), "a c\nf");
  assert.equal(visibleProse("Closes `x` #7"), "Closes \uFFFC #7");
});
