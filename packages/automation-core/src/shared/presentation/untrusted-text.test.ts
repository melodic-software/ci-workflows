import assert from "node:assert/strict";
import test from "node:test";

import { replaceUnshownText, sanitizeBoundedWorkItemComment } from "./index.ts";

const NOTE = "[HTML comment removed]";
for (const [name, body, expected] of [
  ["a comment", "a<!-- x\ny -->b", `a${NOTE}b`],
  ["several comments", "a<!-- x -->b<!-- y -->", `a${NOTE}b${NOTE}`],
  ["a comment split by an invisible character", "a<!-\u200B- x -->b", `a${NOTE}b`],
  ["an empty comment", "a <!--> b <!---> c", `a ${NOTE} b ${NOTE} c`],
  ["comments before any text", "<!-- x -->\n  <!-- y -->\nText", "Text"],
  ["only comments", "<!-- x -->\n<!-- y -->\n", ""],
  ["only an unclosed comment", "  <!-- x\n\nhidden", ""],
  ["a comment after a non-breaking space", "\u00A0<!-- x -->", NOTE],
  ["an indented comment", "- one\n  <!-- x -->\n- two", `- one\n  ${NOTE}\n- two`],
  [
    "a comment that never closes",
    "Visible\n\n  <!-- hidden\n\nhidden",
    "Visible\n\n  [unclosed HTML comment and all text after it removed]",
  ],
  ["a comment in a code span", "Match `<!-- x -->`.", `Match \`${NOTE}\`.`],
  ["a comment in a fence", "```html\n<!-- x -->\n```\nend", `\`\`\`html\n${NOTE}\n\`\`\`\nend`],
  ["a comment in indented code", "    <!-- x -->\n\nend", `${NOTE}\n\nend`],
  ["a fence that its list ends", "- ```\n<!-- x -->\nend", `- \`\`\`\n${NOTE}\nend`],
  ["code without comments", "Use `a --> b` and `@types/node`.", "Use `a --> b` and `@types/node`."],
] as const) {
  test(`sanitizeBoundedWorkItemComment handles ${name}`, () => {
    assert.equal(sanitizeBoundedWorkItemComment(body), expected);
  });
}

test("sanitizeBoundedWorkItemComment cuts long text between whole characters", () => {
  for (const pad of ["", "x"]) {
    const cut = sanitizeBoundedWorkItemComment(`${pad}${"\u{1F600}".repeat(50)}`, 60);
    assert.ok(cut.length <= 60);
    assert.ok(cut.endsWith("\n[text after this point removed]"));
    assert.doesNotMatch(cut, /\p{Surrogate}/u);
  }
});

function cpuMsOf(run: () => void): number {
  const before = process.threadCpuUsage();
  run();
  const { user, system } = process.threadCpuUsage(before);
  return (user + system) / 1000;
}

for (const unit of ["<!--", "x<!--", "<!-->", "x<!-- -->", " \n<!-->", "-->"]) {
  test(`sanitizeBoundedWorkItemComment stays fast on repeated ${unit}`, () => {
    const body = `\u{1F534}${unit.repeat(65_000 / unit.length)}`;
    const cpuMs = cpuMsOf(() => sanitizeBoundedWorkItemComment(body));
    assert.ok(cpuMs < 500, `took ${cpuMs} ms of CPU time`);
  });
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const FILE = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";
const UPLOAD = `https://github.com/user-attachments/assets/${FILE}`;
const PULL = "https://github.com/acme/demo/pull/5";
for (const [body, shown] of [
  ["## Steps\n\n1. Run **it**\n2. See `a_b`", "Steps\n\nRun it\nSee a_b"],
  ["- [ ] one\n- [x] two\n> three\n- 1. four", "one\ntwo\nthree\nfour"],
  ["| a | b |\n|---|:-:|\n| c | d |", "a\nb\n\n\n\n\nc\nd"],
  ["See [the `docs`](docs/a.md#b) now", "See the docs now"],
  ["See [it](https://h.test/a_(b)) now", "See it now"],
  ["``` js\nconst a = [b_c];\n```", "const a = [b_c];"],
  ["    <?php echo 1;", "<?php echo 1;"],
  ["Match `<!-- x -->` and `<p>`.", "Match <!-- x --> and <p>."],
  ["Match `&lt;` at `12:30:45`.", "Match &lt; at 12:30:45."],
  ["Not #5 (the old one)", "Not #5 (the old one)"],
  ["<details><summary>Log</summary>\n\nx\n</details>", "Log\nx"],
  [`<img width="60" height="8" alt="Image" src="${UPLOAD}" />`, ""],
  [`![Screenshot 2026-12-15 at 10.00.00 AM](${UPLOAD})`, ""],
  ["\u{1F534} Übung *日本語*", "\u{1F534} Übung 日本語"],
  ["1. Run it\n\n```\n1. x\n12. y\n```", "Run it\n\n1. x\n12. y"],
  ["It costs $5 or $6 in `C:\\color`", "It costs $5 or $6 in C:\\color"],
  ["<details>\n\nx\n</details>", "Details\nx"],
  ["Steps:\n\n1. \n2.", "Steps:"],
  ['See <a href="https://h.test/a">the docs</a> now', "See the docs now"],
  [`See [it](${PULL}) and \`${PULL}\``, `See it and ${PULL}`],
  ["1. Open it\n\nStep 1. Open it fails", "Open it\n\nStep 1. Open it fails"],
  ["- [x] done\n\nUse `- [x] done`", "done\n\nUse - [x] done"],
  ["1. \n\nSince 1.2", "Since 1.2"],
  ["- :x: one\n- :+1: two", "\u274C one\n\u{1F44D} two"],
  ["Version (0123456) or build.0123456789 on", "Version (0123456) or build.0123456789 on"],
  ["> ```\n> 12. x\n> ```", "12. x"],
  ["Costs **$5**\n\n`C:\\x`\n\nor $6", "Costs $5\n\nC:\\x\n\nor $6"],
  ["```math\n\\sum_1^n x\n```", "$$\\sum_1^n x$$"],
  ["So $x^2$ and $`\\frac{a}{b}`$", "So $x^2$ and $\\frac{a}{b}$"],
  ["", ""],
] as const) {
  test(`replaceUnshownText keeps what GitHub shows: ${body}`, () => {
    assert.equal(replaceUnshownText(body, shown), body);
  });
}

for (const [body, shown, expected] of [
  [
    `In ${SHA} of a/b@${SHA} and acme/demo#5 :ship: &amp; so`,
    "In 0123456 of a/b@0123456 and #5 \u{1F6A2} & so",
    "In 0123456 of a/b@0123456 and #5 [emoji] &amp; so",
  ],
  [`At ${PULL} it fails`, "At #5 it fails", "At #5 it fails"],
  [`At ${PULL} now`, "At acme/demo#5 now", "At acme/demo#5 now"],
  [`See ${PULL}#issuecomment-12 now`, "See #5 (comment) now", "See #5 (comment 12) now"],
  [`See ${PULL}#pullrequestreview-12 now`, "See #5 (review) now", "See #5 (review 12) now"],
  [`At https://github.com/me/demo/commit/${SHA} now`, "At me@0123456 now", "At me@0123456 now"],
  [`At ${SHA}, not \`${SHA}\``, `At 0123456, not ${SHA}`, `At 0123456, not \`${SHA}\``],
  [
    "\u{1F1E9}\u{1F1EA} fails, `\u{1F1EB}\u{1F1F7}` works",
    "\u{1F1E9}\u{1F1EA} fails, \u{1F1EB}\u{1F1F7} works",
    "\u{1F1E9}\u{1F1EA} fails, `\u{1F1EB}\u{1F1F7}` works",
  ],
  ["A :us: \u{1F389}", "A \u{1F1FA}\u{1F1F8} \u{1F389}", "A [emoji] \u{1F389}"],
] as const) {
  test(`replaceUnshownText shortens what GitHub shortens: ${body}`, () => {
    assert.equal(replaceUnshownText(body, shown), expected);
  });
}

for (const [visible, shown] of [
  ["\\[a](&#49;2)", "[a](12)"],
  ["\\[a](&#49;234567)", "[a](1234567)"],
  ["\\[a](:tada:)", "[a](\u{1F389})"],
  ["> ```\n> 12. x\n> ```", "12. x"],
  [">     12. x", "12. x"],
  ["<pre>12. <b>x</b></pre>", "12. x"],
  ["1. a\n2. b", "a\nb"],
  ["\u{1F1EE} \u{1F1F0} \u{1F1F8}", "\u{1F1EE} \u{1F1F0} \u{1F1F8}"],
] as const) {
  for (const hidden of [
    "one.two/six.ten#1 two.six/ten.one#2",
    "one.two.six.ten@1234567",
    ":one::two:",
    ":one: :two:",
    "\u{1F1F8}\u{1F1F0}\u{1F1EE}",
    "\u{1F1F8} \u{1F1F0} \u{1F1EE}",
  ]) {
    test(`replaceUnshownText drops hidden words beside ${visible}: ${hidden}`, () => {
      const result = replaceUnshownText(`${visible}\n\n[//]: # (${hidden})`, shown);
      assert.doesNotMatch(result, /one|two|six|ten/u);
      assert.doesNotMatch(result.split("[//]: #")[1] ?? "", /\p{Regional_Indicator}/u);
    });
  }
}

const FORMULA_NOTE = "[formulas below may hide text from readers; nothing was removed]";
for (const formula of [
  "$\\color{white}{b}$",
  "$\\colorbox{black}{b}$",
  "$\\mathrlap{b}$",
  "$a\\kern-900em$",
  "$a \\\\[-900em] b$",
  "$a\nb\\color{white}{c}$",
  "$$\na % b\n$$",
  "$a\\$ \\color{white}{b}$",
  "$a \\\\*[-900em] b$",
  "$a &copy; b$",
  "$a \\&#98; b$",
  "`$$`\n\n$$\n\\color{white}{b}\n$$",
  "$\\color{white}{b}$\u504F",
  "$\u00A0\\color{white}{b}$",
  "$$\\text{$x$}\\color{white}{b}$$",
  `$${"a".repeat(3_000)}\\color{white}{b}$`,
]) {
  test(`replaceUnshownText puts a note before text with a formula like ${formula.slice(-30)}`, () => {
    assert.equal(
      replaceUnshownText(`a ${formula} c`, `a ${formula} c`),
      `${FORMULA_NOTE}\na ${formula} c`,
    );
  });
}

for (const [body, shown] of [
  ["$` \\color{white}{b} `$", "$ \\color{white}{b} $"],
  ["$\\color{white}{b}$\u200Bc", "$\\color{white}{b}$\u200Bc"],
  ["$`\\color{white}{b}`$**c**", "$\\color{white}{b}$c"],
  ["<b title='$\\c{b}$c'>$`\\c{b}`$</b>c", "$\\c{b}$c"],
] as const) {
  test(`replaceUnshownText puts a note before a formula in other Markdown: ${body}`, () => {
    const result = replaceUnshownText(body, shown);
    assert.ok(result.startsWith(`${FORMULA_NOTE}\n`), result);
  });
}

for (const body of [
  "```math\n\\color{white}{b}\n```",
  "~~~math\n\\color{white}{b}\n~~~",
  "- ```math\n  \\color{white}{b}\n  ```",
  "```math\n\\color{white}{b}",
  "```math\n\\color{white}{b}\n```\n\n[x]: y",
]) {
  test(`replaceUnshownText puts a note before a drawn formula: ${body}`, () => {
    const result = replaceUnshownText(body, "$$\\color{white}{b}$$");
    assert.ok(result.startsWith(`${FORMULA_NOTE}\n`));
  });
}

for (const [body, shown] of [
  ["It costs $5, up 20% from **last year** to $6", "It costs $5, up 20% from last year to $6"],
  [
    '```powershell\n$a = "$env:B\\Tiny"\nRemove C:\\c\nWrite $a\n```',
    '$a = "$env:B\\Tiny"\nRemove C:\\c\nWrite $a',
  ],
] as const) {
  test(`replaceUnshownText keeps all ordinary text between dollar signs: ${body}`, () => {
    assert.equal(replaceUnshownText(body, shown), `${FORMULA_NOTE}\n${body}`);
  });
}

test("replaceUnshownText keeps a long log and the text after it", () => {
  for (const line of [
    "2026-12-15T12:02:18Z INFO request",
    "12:02:18 INFO request",
    "  at com.acme.Demo.<init>(Demo.java:42) #",
    "src/a.ts:12:5 - error TS2304 in",
  ]) {
    const log = Array.from({ length: 2_000 }, (_, i) => `${line} ${i}`);
    const shown = `${log.join("\n")}\n\nExpected\n\nIt works`;
    const body = `\`\`\`\n${log.join("\n")}\n\`\`\`\n\n## Expected\n\nIt works`;
    assert.equal(replaceUnshownText(body, shown), body);
  }
});

const HIDDEN = "[hidden text removed]";
for (const [name, body, shown, expected] of [
  [
    "a comment",
    "One <!-- x --> two\n<!-- y",
    "One  two",
    "One [HTML comment removed] two\n[unclosed HTML comment and all text after it removed]",
  ],
  [
    "a part in angle brackets",
    "Takes <one value> of `<b>` here",
    "Takes  of <b> here",
    `Takes ${HIDDEN} of \`<b>\` here`,
  ],
  ["an attribute", '<details class="one two">x</details>', "x", `${HIDDEN}x</details>`],
  [
    "a long image description",
    `![Some words here](${UPLOAD})\n<img alt="More words" src="${UPLOAD}">`,
    "",
    `![${HIDDEN}](${UPLOAD})\n![${HIDDEN}](${UPLOAD})`,
  ],
  ["an image from elsewhere", "a ![x](https://h.test/b)", "a", `a ${HIDDEN}`],
  [
    "a link title",
    'See [it](https://h.test/a "One two") now',
    "See it now",
    `See [it](https://h.test/a) ${HIDDEN} now`,
  ],
  [
    "a code label",
    "```one-two\nx\n```\n\n~~~js one two\ny\n~~~",
    "x\n\ny",
    `\`\`\`${HIDDEN}\nx\n\`\`\`\n\n~~~${HIDDEN}\ny\n~~~`,
  ],
  [
    "a code label and a part in angle brackets",
    "```one-two\n<x y>\n```\n\nTakes <x y>",
    "<x y>\n\nTakes",
    `\`\`\`${HIDDEN}\n<x y>\n\`\`\`\n\nTakes ${HIDDEN}`,
  ],
  ["small text", "a <sub>b</sub>", "a b", `a ${HIDDEN}b${HIDDEN}`],
  [
    "a placeholder that code shows elsewhere",
    "Takes <path> or `<path>`",
    "Takes  or <path>",
    `Takes ${HIDDEN} or \`<path>\``,
  ],
  [
    "a tag for a link without a label",
    'a <a href="https://h.test/b"></a> c',
    "a  c",
    `a ${HIDDEN}</a> c`,
  ],
] as const) {
  test(`replaceUnshownText puts a note in place of ${name}`, () => {
    assert.equal(replaceUnshownText(body, shown), expected);
  });
}

const FORMATTING_NOTE = "[formatting and any hidden text removed]";
for (const [name, body, shown] of [
  ["a hidden line", "# One\n\nTwo words", "One"],
  ["a block that GitHub draws", "```mermaid\na --> b\n```", "a --> b\n\nLoading"],
  [
    "a hidden line that repeats part of a shown one",
    "Do not run the tests.\n\nrun the tests",
    "Do not run the tests.",
  ],
  ["words in another order", "b c a d", "a b\nc d"],
  ["letters that count as symbols", "a\n\nⓈⓀⒾⓅ", "a"],
  ["a link without a label", "a [](https://h.test/b) c", "a  c"],
  ["a link address without a link", "a\n\n[x]: https://h.test/b", "a"],
  ["a reference", "a\n\n[//]: # (one/two#1 b/c#2)", "a"],
  ["a character reference", "a\n\n[//]: # (&one; &#115;)", "a"],
  [
    "references next to a shown number",
    "a\n\n[//]: # (one/two#1 b/c#2)\n\n    12. x",
    "a\n\n12. x",
  ],
  ["everything without a shown text", "One\n\nTwo", ""],
] as const) {
  test(`replaceUnshownText gives the plain text for ${name}`, () => {
    assert.equal(replaceUnshownText(body, shown), `${FORMATTING_NOTE}\n${shown}`.trimEnd());
  });
}

for (const unit of [
  "a\n",
  "a :x: ",
  ":x",
  "<a href=",
  "<b ",
  "[a]: ",
  "[a](",
  "![",
  "![](",
  "b",
  "- [ ] ",
  "a/b",
  "a/b#1 ",
  "0a",
  " ",
  ">",
  " >",
  "\n ",
  "~~~",
  "~~~ ",
  "&a",
  '](a "',
  "<!-- a -->",
  "<!--",
  "\u{1F600}",
  "1. a\n",
  "$",
  "$\\color",
  "\\color$",
  "$a",
  "$a$ ",
  "\\$",
  "```math\n",
  "https://github.com/a/b/issues/1 ",
]) {
  test(`replaceUnshownText stays fast on repeated ${JSON.stringify(unit)}`, () => {
    const body = `${unit.repeat(65_000 / unit.length)}x`;
    for (const shown of [`${"ab".repeat(32_000)}z`, body]) {
      const cpuMs = cpuMsOf(() => replaceUnshownText(body, shown));
      assert.ok(cpuMs < 1_000, `took ${cpuMs} ms of CPU time`);
    }
  });
}

test("replaceUnshownText stays fast on many different names", () => {
  const body = Array.from({ length: 9_000 }, (_, i) => `:${i}x:`).join("");
  const cpuMs = cpuMsOf(() => replaceUnshownText(body, "a".repeat(65_000)));
  assert.ok(cpuMs < 1_000, `took ${cpuMs} ms of CPU time`);
});
