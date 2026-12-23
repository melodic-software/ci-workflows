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
  stripHtmlComments,
} from "./index.ts";

test("sanitizer escapes mentions, dashes, BiDi controls, HTML comments, and table pipes cleanly", () => {
  const dirty = `Hi @alice\u202E \u2014 <!-- secret -->\nsecond line`;
  assert.equal(stripBiDiControlChars("a\u200Bb\u202Ec\uFEFFd"), "abcd");
  assert.equal(normalizeEmDashes("a\u2014b"), "a-b");
  assert.equal(
    neutralizeMentions("ping @bob foo@bar"),
    "ping @\u200Bbob foo@\u200Bbar",
  );
  assert.equal(neutralizeHtmlComments("<!-- x -->"), "&lt;!-- x --&gt;");
  assert.equal(escapeHtmlAngles("<script>"), "&lt;script&gt;");
  assert.equal(
    escapePlainText("a\u200b & <b> \\ `c` ~~~ \u2014 d"),
    "a &amp; &lt;b&gt; \\\\ \\`c\\` \\~\\~\\~ - d",
  );
  assert.equal(
    escapePlainText("Bearer abc~def\u200bghijklmnopqrstu"),
    "Bearer [REDACTED]",
  );
  assert.equal(
    escapePlainText("Bearer ab\u2014cd~efghijklmnop"),
    "Bearer [REDACTED]",
  );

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

test("stripHtmlComments and stripCodeFences operate independently", () => {
  const md = [
    "Intro text",
    "<!-- hidden comment -->",
    "```ts",
    "## Not a heading",
    "Fixes #999",
    "```",
    "Visible text",
  ].join("\n");

  const withoutComments = stripHtmlComments(md);
  assert.ok(!withoutComments.includes("hidden comment"));
  assert.ok(withoutComments.includes("Fixes #999"));

  const withoutFences = stripCodeFences(withoutComments);
  assert.ok(!withoutFences.includes("Fixes #999"));
  assert.ok(withoutFences.includes("Visible text"));
});
