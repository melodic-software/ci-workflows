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
  textOutsideFences,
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
    ["tab after an item marker", "-\t```\n  <!-- hidden -->after", "-\t```\n  after"],
    [
      "tab that indents a line of an item",
      "-\t```\n\t<!-- shown -->\n<!-- hidden -->after",
      "-\t```\n\t<!-- shown -->\nafter",
    ],
    [
      "tab shared by an outer and an inner item",
      "- -\t~~~\n\t<!-- shown -->\n   <!-- hidden -->after",
      "- -\t~~~\n\t<!-- shown -->\n   after",
    ],
    ["fence behind a tab", "\t```\n<!-- hidden -->after", "\t```\nafter"],
    [
      "fence in an HTML block",
      "<div>\n```\n<!-- hidden -->\n```\n`<!-- hidden -->`\n\n`<!-- shown -->`",
      "<div>\n```\n\n```\n``\n\n`<!-- shown -->`",
    ],
    [
      "fence in an HTML block that interrupts a paragraph in a quote",
      "> a\n> </TD>\n> ```\n> <!-- hidden -->\n```\n<!-- shown -->",
      "> a\n> </TD>\n> ```\n> \n```\n<!-- shown -->",
    ],
    [
      "fence in an HTML block that a blank line does not end",
      "<pre>\n\n```\n<!-- hidden --></pre>\n```\n<!-- shown -->",
      "<pre>\n\n```\n</pre>\n```\n<!-- shown -->",
    ],
    [
      "fence after a lone tag",
      '<a title="x">\n~~~\n<!-- hidden -->after',
      '<a title="x">\n~~~\nafter',
    ],
    [
      "fence after a lone tag that continues a paragraph",
      "a\n<b>\n~~~\n<!-- shown -->",
      "a\n<b>\n~~~\n<!-- shown -->",
    ],
    ...[
      '<b title="`">',
      "<b title='`' x=y />",
      '<b title="\n`">',
      "<http://e.example/`>",
      "<x`y@e.example>",
      "<?p ` ?>",
      "<?p\n` ?>",
      "<!A ` >",
      "<![CDATA[ ` ]]>",
      "<![cdata[ ` ]]>",
    ].map(
      (markup) =>
        [
          `backtick in ${JSON.stringify(markup)}, which opens no code span`,
          `a ${markup} <!-- hidden --> \`c\``,
          `a ${markup}  \`c\``,
        ] as const,
    ),
    ...[
      "</b `>",
      "<b `>",
      "<a:`>",
      "<!a `>",
      "<!A`>",
      "< b `>",
      "<x`@e->",
      "<\u212Aa:`>",
      '\\<b title="`">',
    ].map(
      (markup) =>
        [
          `backtick in ${JSON.stringify(markup)}, which is text`,
          `a ${markup} <!-- shown --> \`c`,
          `a ${markup} <!-- shown --> \`c`,
        ] as const,
    ),
    ...[
      'a <b\nx="y">z</b>, `<!-- shown -->` and `<!-- shown -->`',
      'a <b title="\nx"> `<!--` b `-->` c',
      "a <br\n/>`<!-- shown -->`",
      '> a <b\n> x="y"> `<!-- shown -->`',
      "a <?p\n?> `<!-- shown -->`",
      "a <b\nthen `<!-- shown -->`",
      'a <b title="\nx `<!-- shown -->`',
      "a <?p\n`<!-- shown -->`",
    ].map(
      (markdown) =>
        [
          `code span after markup in ${JSON.stringify(markdown)}, which ends or is text`,
          markdown,
          markdown,
        ] as const,
    ),
    [
      "backtick in a tag that a quote marker does not end",
      "> a <b\n> x='`'> <!-- hidden --> `c`",
      "> a <b\n> x='`'>  `c`",
    ],
    ...[
      ['<b x="`', '">'],
      ['<b x="`', '\n`">'],
      ["<?p ", " ?>"],
      ["<?p \\", " ?>"],
      ["<![CDATA[", "]]>"],
    ].map(
      ([open, close]) =>
        [
          `comment inside ${JSON.stringify(`${open}${close}`)}, which GitHub does not show`,
          `a ${open}<!-- hidden -->${close} \`<!-- shown -->\``,
          `a ${open}${close} \`<!-- shown -->\``,
        ] as const,
    ),
    [
      "comment marker in an attribute that another marker outside does not close",
      'a <b x="<!--"> shown -->',
      'a <b x="<!--"> shown -->',
    ],
    ["code span after a comment block", "<!-- a -->`<!-- hidden -->`", "``"],
    ["code span in a processing instruction", "<?a\n\n`<!-- hidden -->` ?>", "<?a\n\n`` ?>"],
    ["code span in a declaration", "<!A\n\n`<!-- hidden -->`", "<!A\n\n``"],
    ["code span in CDATA", "<![CDATA[\n\n`<!-- hidden -->`", "<![CDATA[\n\n``"],
    [
      "fence in an HTML block with a no-break space on a line of its own",
      "<div>\n```\n\u00A0\n```\n<!-- hidden -->after",
      "<div>\n```\n\u00A0\n```\nafter",
    ],
    [
      "fence mark before a no-break space, which closes nothing",
      "~~~\nx\n~~~\u00A0\n~~~\n<!-- hidden -->after",
      "~~~\nx\n~~~\u00A0\n~~~\nafter",
    ],
    ...[
      "<search x>y",
      "<!a",
      "<div\u00A0>",
      "<b>\u00A0",
      "<a\u00A0b>",
      "<lin\u212A>",
      "<\u017Fection>",
    ].map(
      (line) =>
        [
          `fence after ${JSON.stringify(line)}, which opens no HTML block on GitHub`,
          `${line}\n\`\`\`\n\n>\n\`\`\`\n<!-- hidden -->after`,
          `${line}\n\`\`\`\n\n>\n\`\`\`\nafter`,
        ] as const,
    ),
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

test("visibleText ends a comment where GitHub does", () => {
  const cases: readonly (readonly [markdown: string, visible: string])[] = [
    ["<!-- hidden --!>shown\n\nshown --> shown", "shown\n\nshown --> shown"],
    ["<!-- hidden --!>a <!-- hidden --!>b <!-- hidden -->c", "a b c"],
    ["<div>\n<!-- hidden --!>shown\n</div>", "<div>\nshown\n</div>"],
    ["<!-- hidden <!--!>shown", "shown"],
    ["<!----!>shown", "shown"],
    ["<!--!>hidden --> shown", " shown"],
    ["a\n\n<!-- hidden\n\nhidden", "a\n\n"],
    ["> <!-- hidden\n\nhidden", "> "],
    ["<div>\n<!-- hidden\n\nhidden --> hidden", "<div>\n"],
    ["<!-- hidden -->shown <!-- hidden\n\nhidden", "shown "],
    ["a <!-- hidden --!>shown --> shown", "a shown --> shown"],
    ["a <!-- hidden --!>`<!-- hidden -->` shown", "a `` shown"],
    ["a <!-- shown --!>shown", "a <!-- shown --!>shown"],
    ["a <!-- shown\n\nshown --> shown", "a <!-- shown\n\nshown --> shown"],
    ["- a <!-- hidden\nhidden --> shown", "- a  shown"],
  ];
  for (const [markdown, visible] of cases) {
    assert.equal(visibleText(markdown), visible, markdown);
  }
});

test("visibleText reads a long paragraph of unclosed markup in linear time", () => {
  const openers = ["<?", "<!A ", "<![CDATA[", '<b x="', "<b x", "<x`"];
  for (const opener of openers.flatMap((markup) => [markup, `${markup}\nb `])) {
    const markdown = `a ${opener.repeat(100_000)}`;
    const started = performance.now();
    assert.equal(visibleText(markdown), markdown);
    assert.ok(performance.now() - started < 5_000, opener);
  }
});

test("visibleProse drops comments and code but keeps the text around them", () => {
  assert.equal(visibleProse("a <!-- b -->c\n```\nd\n```\n- ~~~\n  e\nf"), "a c\nf");
  assert.equal(visibleProse("Closes `x` #7"), "Closes \uFFFC #7");
  assert.equal(visibleProse("```\nx\n```\u00A0\n```\nCloses #7"), "Closes #7");
});

test("textOutsideFences drops comments and fenced code but keeps code spans", () => {
  assert.equal(textOutsideFences("a <!-- b -->`c`\n```ts\nd\n```\ne"), "a `c`\ne");
  assert.equal(textOutsideFences("a ``` b\n~~~\nc"), "a ``` b\n");
});
