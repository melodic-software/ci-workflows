import assert from "node:assert/strict";
import test from "node:test";
import {
  containsNegatedClosingKeyword,
  escapeHtmlAngles,
  escapeMarkdownTableCell,
  escapePlainText,
  extractClosingIssueNumbers,
  formatFrontierStepSummary,
  formatOutcomeBadge,
  formatSeverityBadge,
  formatShortSha,
  formatStageStepSummary,
  listStickyMarkers,
  MAX_PR_BRIEFING_LINES,
  neutralizeHtmlComments,
  neutralizeMentions,
  normalizeEmDashes,
  normalizePrBody,
  parseIssueBodySections,
  parsePrTemplateSections,
  parseStickyCardMeta,
  readStickyMarker,
  renderPrBriefing,
  renderPrVerdictComment,
  renderStageStepSummary,
  renderStickyCard,
  renderStructuredIssueBody,
  renderUnblockStickyComment,
  replaceUnshownText,
  resolvePrTemplateMarkdown,
  sanitizeBoundedWorkItemComment,
  sanitizeInlineText,
  sanitizeLinkUrl,
  sanitizeMultilineText,
  sanitizePlainTitle,
  shouldExpandStickyDetails,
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

test("stripBiDiControlChars removes exactly the listed ranges", () => {
  for (const [first, last] of [
    [0x0000, 0x0000],
    [0x061c, 0x061c],
    [0x200b, 0x200f],
    [0x202a, 0x202e],
    [0x2060, 0x2064],
    [0x2066, 0x2069],
    [0xfe00, 0xfe0f],
    [0xfeff, 0xfeff],
    [0xe0000, 0xe007f],
    [0xe0100, 0xe01ef],
  ] as const) {
    const removed = String.fromCodePoint(first, last);
    assert.equal(
      stripBiDiControlChars(`a${removed}b`),
      "ab",
      first.toString(16),
    );
    const after = String.fromCodePoint(last + 1);
    assert.equal(stripBiDiControlChars(after), after, last.toString(16));
    const before = String.fromCodePoint(Math.max(first - 1, 1));
    assert.equal(stripBiDiControlChars(before), before, first.toString(16));
  }
  assert.equal(
    stripBiDiControlChars("\uD800x\uDC00\u{1F600}"),
    "\uD800x\uDC00\u{1F600}",
  );
});

test("stripCodeFences keeps text after a fence that never closes", () => {
  for (const text of ["", "a ```", "a ```ts\nb", "a ```\nb\n``` c ```\nd"]) {
    assert.equal(
      stripCodeFences(text),
      text.replace("```\nb\n```", ""),
      JSON.stringify(text),
    );
  }
  assert.equal(stripCodeFences("a\n~~~\nb\n~~~"), "a\n");
});

test("sticky card uses automation marker, partition vocabulary, short SHA, provenance, and failure-only <details open>", () => {
  assert.equal(formatShortSha("abcdef1234567890"), "abcdef1");
  assert.equal(shouldExpandStickyDetails("pass"), false);
  assert.equal(shouldExpandStickyDetails("clean"), false);
  assert.equal(shouldExpandStickyDetails("fail"), true);
  assert.equal(shouldExpandStickyDetails("blocked"), true);
  assert.equal(shouldExpandStickyDetails("needs-human"), true);

  const passCard = renderPrVerdictComment({
    heading: "Review Pull Request - Clean",
    outcome: "pass",
    sha: "abcdef1234567890",
    meta: { sha: "abcdef1234567890", outcome: "pass", code: "pass" },
    judgeProvenance: {
      catalogSha: "112233445566",
      resolvedModelId: "claude-sonnet-5-5",
      rubricHash: "998877665544",
    },
    partitions: [
      {
        partition: "part-1",
        outcome: "pass",
        findingsCount: 0,
        summary: "All good",
      },
    ],
    links: [
      {
        label: "Workflow Run",
        url: "https://github.com/org/repo/actions/runs/1",
      },
    ],
    detailsBody: "No findings reported.",
  });

  assert.match(passCard, /^<!-- automation-review-pull-request -->/m);
  assert.match(passCard, /`abcdef1`/);
  assert.match(passCard, /Partition/);
  assert.doesNotMatch(passCard, /\bshard\b/i);
  assert.match(passCard, /^<!-- automation-review-pull-request -->\n/m);
  assert.match(passCard, /<details>/);
  assert.doesNotMatch(passCard, /<details open>/);
  assert.match(passCard, /\[Workflow Run\]\(https:\/\/github\.com/);

  const failCard = renderUnblockStickyComment({
    heading: "Unblock Pull Request - Blocked",
    outcome: "blocked",
    sha: "fedcba987654",
    detailsBody: "Lint failed on @octocat",
  });
  assert.match(failCard, /<details open>/);
  assert.match(failCard, /@\u200Boctocat/);

  const issueCard = renderStickyCard({
    capability: "work-triage",
    heading: "Work Triage - Ready for implementation",
    outcome: "clean",
    bulletItems: ["Normalized acceptance criteria"],
  });
  assert.match(issueCard, /^<!-- automation-work-triage -->/m);
  assert.match(issueCard, /<details>/);

  const parsedNew = readStickyMarker(passCard, "review-pull-request");
  assert.equal(parsedNew.found, true);
  assert.equal(parsedNew.source, "automation");
  assert.equal(parsedNew.meta.outcome, "pass");
  assert.equal(
    parseStickyCardMeta(passCard, "review-pull-request").sha,
    "abcdef1234567890",
  );

  const nonCanonical = [
    "<!-- non-canonical-verdict -->",
    "<!-- non-canonical-verdict:v1 sha=deadbeef outcome=pass -->",
    "### Verdict",
  ].join("\n");
  const parsedOther = readStickyMarker(nonCanonical, "review-pull-request");
  assert.equal(parsedOther.found, false);
  assert.equal(parsedOther.source, "none");
  assert.deepEqual(
    parseStickyCardMeta(nonCanonical, "review-pull-request"),
    {},
  );
});

test("partition cells show a dash for a findings count that is not a number", () => {
  const injected = "ghp_abcdefghijklmnopqrstuvwxyz0123";
  const partitions = [
    {
      partition: "part-1",
      outcome: "pass",
      findingsCount: injected as unknown as number,
      summary: "ok",
    },
    { partition: "part-2", outcome: "pass", findingsCount: 0, summary: "ok" },
    { partition: "part-3", outcome: "fail", findingsCount: 3, summary: "ok" },
  ];
  const card = renderPrVerdictComment({
    heading: "Review Pull Request",
    outcome: "pass",
    partitions,
  });
  const summary = renderStageStepSummary({
    stage: "Review Pull Request",
    outcome: "pass",
    partitions,
  });
  for (const text of [card, summary]) {
    assert.ok(!text.includes(injected), text);
    assert.match(text, /\| part-1 \| [^|]+ \| - \| ok \|/);
    assert.match(text, /\| part-2 \| [^|]+ \| 0 \| ok \|/);
    assert.match(text, /\| part-3 \| [^|]+ \| 3 \| ok \|/);
  }
});

test("step summary renders badges, 7-char SHA, partitions, and frontier without IO", () => {
  assert.equal(formatOutcomeBadge("clean"), "PASS");
  assert.equal(formatSeverityBadge("critical"), "[CRITICAL]");

  const summary = renderStageStepSummary({
    stage: "Review Pull Request",
    outcome: "fail",
    sha: "1234567890abcdef",
    findingsCount: 2,
    durationMs: 420,
    detailsBody: "Two issues found.",
  });
  assert.match(summary, /FAIL/);
  assert.match(summary, /`1234567`/);
  assert.match(summary, /<details open>/);
  assert.equal(
    summary,
    formatStageStepSummary({
      stage: "Review Pull Request",
      outcome: "fail",
      sha: "1234567890abcdef",
      findingsCount: 2,
      durationMs: 420,
      detailsBody: "Two issues found.",
    }),
  );

  const frontier = formatFrontierStepSummary({
    heading: "Merge Queue Frontier",
    entries: [
      { prNumber: 42, state: "ready", title: "Fix #10", reason: "Clean" },
    ],
  });
  assert.match(frontier, /#42/);
});

test("PR briefing enforces <= 40 lines and PR template respects closing and negated keywords", () => {
  const longInput = Array.from({ length: 45 }, (_, i) => `Summary item ${i}`);
  const briefing = renderPrBriefing({
    summaryLines: longInput,
    fixLines: ["Adjusted parser"],
    verificationLines: ["Ran unit tests"],
    closingRefs: ["#42", "owner/other#7"],
  });
  assert.ok(briefing.split("\n").length <= MAX_PR_BRIEFING_LINES);
  assert.match(briefing, /Closes #42, Closes owner\/other#7/);

  const prText = [
    "Does not close #10 because more work remains.",
    "Fixes #20",
    "```md",
    "Closes #999",
    "```",
  ].join("\n");
  assert.equal(containsNegatedClosingKeyword(prText), true);
  assert.deepEqual(extractClosingIssueNumbers(prText), ["#20"]);

  const template = "## Summary\n\n## Fix\n\n## Verification\n\n## Related\n";
  const resolved = resolvePrTemplateMarkdown(template, {
    summaryLines: ["Added sanitizer"],
    fixLines: ["Updated sticky comment renderer"],
    verificationLines: ["node --test"],
    closingRefs: ["#55"],
  });
  assert.equal(parsePrTemplateSections(template).size, 4);
  assert.match(resolved, /Closes #55/);
  assert.ok(normalizePrBody("a\nb\nc", { maxLines: 2 }).endsWith("..."));
});

test("issue body helpers format contract sections and sanitize comments cleanly", () => {
  const issue = renderStructuredIssueBody({
    summary: "Enforce 0-IO presentation",
    context: "Needed for pure slices",
    acceptanceCriteria: ["Render automation-* markers"],
    verificationPlan: ["Run presentation.test.ts"],
    outOfScope: ["Docs migration"],
    filesLikelyAffected: ["packages/automation-core/src/shared/presentation/"],
    parentWorkItemId: "GH-100",
  });
  const parsed = parseIssueBodySections(issue);
  assert.equal(parsed.Summary, "Enforce 0-IO presentation");
  assert.ok(
    parsed["Acceptance Criteria"]?.includes(
      "- [ ] Render automation-* markers",
    ),
  );
  assert.ok(parsed.Context?.includes("GH-100"));

  assert.equal(
    sanitizeBoundedWorkItemComment(
      "<!-- hidden -->ping @maintainer\u2014hi",
      100,
    ),
    "ping @maintainer-hi",
  );
});

const NOTE = "[HTML comment removed]";
for (const [name, body, expected] of [
  ["a comment", "a<!-- x\ny -->b", `a${NOTE}b`],
  ["several comments", "a<!-- x -->b<!-- y -->", `a${NOTE}b${NOTE}`],
  [
    "a comment split by an invisible character",
    "a<!-\u200B- x -->b",
    `a${NOTE}b`,
  ],
  ["an empty comment", "a <!--> b <!---> c", `a ${NOTE} b ${NOTE} c`],
  ["comments before any text", "<!-- x -->\n  <!-- y -->\nText", "Text"],
  ["only comments", "<!-- x -->\n<!-- y -->\n", ""],
  ["only an unclosed comment", "  <!-- x\n\nhidden", ""],
  ["a comment after a non-breaking space", "\u00A0<!-- x -->", NOTE],
  [
    "an indented comment",
    "- one\n  <!-- x -->\n- two",
    `- one\n  ${NOTE}\n- two`,
  ],
  [
    "a comment that never closes",
    "Visible\n\n  <!-- hidden\n\nhidden",
    "Visible\n\n  [unclosed HTML comment and all text after it removed]",
  ],
  ["a comment in a code span", "Match `<!-- x -->`.", `Match \`${NOTE}\`.`],
  [
    "a comment in a fence",
    "```html\n<!-- x -->\n```\nend",
    `\`\`\`html\n${NOTE}\n\`\`\`\nend`,
  ],
  ["a comment in indented code", "    <!-- x -->\n\nend", `${NOTE}\n\nend`],
  [
    "a fence that its list ends",
    "- ```\n<!-- x -->\nend",
    `- \`\`\`\n${NOTE}\nend`,
  ],
  [
    "code without comments",
    "Use `a --> b` and `@types/node`.",
    "Use `a --> b` and `@types/node`.",
  ],
] as const) {
  test(`sanitizeBoundedWorkItemComment handles ${name}`, () => {
    assert.equal(sanitizeBoundedWorkItemComment(body), expected);
  });
}

test("sanitizeBoundedWorkItemComment cuts long text between whole characters", () => {
  for (const pad of ["", "x"]) {
    const cut = sanitizeBoundedWorkItemComment(
      `${pad}${"\u{1F600}".repeat(50)}`,
      60,
    );
    assert.ok(cut.length <= 60);
    assert.ok(cut.endsWith("\n[text after this point removed]"));
    assert.doesNotMatch(cut, /\p{Surrogate}/u);
  }
});

/**
 * CPU time of this thread, which a busy machine doesn't inflate as it does elapsed
 * time. Work on other threads or time spent waiting doesn't count.
 */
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
  [
    "Version (0123456) or build.0123456789 on",
    "Version (0123456) or build.0123456789 on",
  ],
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
  [
    `See ${PULL}#issuecomment-12 now`,
    "See #5 (comment) now",
    "See #5 (comment 12) now",
  ],
  [
    `See ${PULL}#pullrequestreview-12 now`,
    "See #5 (review) now",
    "See #5 (review 12) now",
  ],
  [
    `At https://github.com/me/demo/commit/${SHA} now`,
    "At me@0123456 now",
    "At me@0123456 now",
  ],
  [
    `At ${SHA}, not \`${SHA}\``,
    `At 0123456, not ${SHA}`,
    `At 0123456, not \`${SHA}\``,
  ],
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
      const result = replaceUnshownText(
        `${visible}\n\n[//]: # (${hidden})`,
        shown,
      );
      assert.doesNotMatch(result, /one|two|six|ten/u);
      assert.doesNotMatch(
        result.split("[//]: #")[1] ?? "",
        /\p{Regional_Indicator}/u,
      );
    });
  }
}

const FORMULA_NOTE =
  "[formulas below may hide text from readers; nothing was removed]";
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
  [
    "It costs $5, up 20% from **last year** to $6",
    "It costs $5, up 20% from last year to $6",
  ],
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
  [
    "an attribute",
    '<details class="one two">x</details>',
    "x",
    `${HIDDEN}x</details>`,
  ],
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
  [
    "a block that GitHub draws",
    "```mermaid\na --> b\n```",
    "a --> b\n\nLoading",
  ],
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
    assert.equal(
      replaceUnshownText(body, shown),
      `${FORMATTING_NOTE}\n${shown}`.trimEnd(),
    );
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

test("renderStickyCard bounds the body under the GitHub comment limit and marks the cut", () => {
  const short = renderPrVerdictComment({
    heading: "Review",
    outcome: "fail",
    detailsBody: "short",
  });
  assert.doesNotMatch(short, /\(cut\)/);

  for (const pad of ["", "x"]) {
    const long = renderPrVerdictComment({
      heading: "Review",
      outcome: "fail",
      detailsBody: `${pad}${"\u{1F600}".repeat(40_000)}`,
    });
    assert.equal(
      readStickyMarker(long, "review-pull-request").source,
      "automation",
    );
    assert.ok(long.length <= 60_000);
    assert.ok(long.endsWith("\n\n(cut)"));
    assert.ok(long.isWellFormed());
  }
});

for (const text of [
  "Fixes #12",
  "resolved: acme/demo#34",
  "It closes **#12**",
  "close GH-12",
  "Fix https://github.com/acme/demo/issues/12",
  "_Fixes #12_",
  "__Fixes__ #12",
  "Fixes _#12_",
  `Fixes${" ".repeat(40)}#12`,
  "Fixes <b>#12</b>",
  String.raw`Fixes GH\-12`,
  '`git commit -m "fixes #12"`',
  "`git commit -m 'Fixes: acme/demo#12'`",
  "``Fixes _#12_`",
  '<b title="`">Fixes **#12** `',
  "See http://a.test/` Fixes **#12** `",
  "See www.a.test/` Fixes **#12** `",
  "See http://a.test/\u00A0` Fixes **#12** `",
  String.raw`\`Fixes _#12_\``,
]) {
  test(`renderPrBriefing closes no issue named in its text: ${text}`, () => {
    const briefing = renderPrBriefing({
      summaryLines: [text],
      fixLines: [text],
      verificationLines: [text],
      relatedNotes: [text],
    });
    assert.doesNotMatch(
      briefing,
      /(?:closes?|fix(?:es)?|resolved)[^a-z\u200B\n]/iu,
    );
    assert.equal(briefing.replaceAll("\u200B", "").split(text).length, 5);
  });
}

for (const command of [
  "`node --test test/gh-12-fix.test.js`",
  "`pytest tests/issues/1234/test_fix.py`",
  "`npm run lint:fix -- --issue=#12`",
  "`npm run lint:fix -- https://github.com/a/b/issues/12`",
  '`grep -c "&amp;" out.html`',
]) {
  test(`renderPrBriefing leaves code as it can be copied: ${command}`, () => {
    const briefing = renderPrBriefing({
      summaryLines: [],
      fixLines: [],
      verificationLines: [`Ran ${command} for #12`],
    });
    assert.ok(briefing.includes(command));
  });
}

test("renderPrBriefing shows character references as written", () => {
  const briefing = renderPrBriefing({
    summaryLines: ["Part of &#x23;12 and &num;12, a < b --> c"],
    fixLines: [],
    verificationLines: [],
  });
  assert.doesNotMatch(briefing, /&(?:#|num)/u);
  assert.ok(briefing.includes("a < b --&gt; c"));
});

test("renderPrBriefing keeps its own closing references and plain text", () => {
  const briefing = renderPrBriefing({
    summaryLines: ["Fixes a typo in section 12"],
    fixLines: ["Closed the file handle"],
    verificationLines: ["See #12"],
    closingRefs: ["#42"],
  });
  assert.match(briefing, /^Closes #42$/mu);
  assert.ok(!briefing.includes("\u200B"));
});

test("sticky markers are listed in body order with their own metadata", () => {
  const body = [
    "intro",
    "<!-- automation-alpha -->",
    "text",
    "  <!-- automation-beta -->  ",
    "<!-- automation-beta:v1 sha=1 attempt=2 -->",
    "<!-- automation-alpha -->",
    "<!-- automation-alpha:v1 sha=3 -->",
  ].join("\r\n");
  const found = (markerTag: string, meta: Record<string, string>) => ({
    found: true,
    source: "automation",
    markerTag,
    meta,
  });
  const none = { found: false, source: "none", meta: {} };
  const alpha = found("automation-alpha", {});
  const beta = found("automation-beta", { sha: "1", attempt: "2" });
  assert.deepEqual(listStickyMarkers(body, "alpha"), [
    alpha,
    found("automation-alpha", { sha: "3" }),
  ]);
  assert.deepEqual(listStickyMarkers(body, "beta"), [beta]);
  assert.deepEqual(listStickyMarkers(body, ""), []);
  assert.deepEqual(readStickyMarker(body, "alpha"), alpha);
  assert.deepEqual(readStickyMarker(body, "beta"), beta);
  assert.deepEqual(readStickyMarker(body, "gamma"), none);
  assert.deepEqual(readStickyMarker(body), alpha);
  assert.deepEqual(readStickyMarker(body, ""), alpha);
  assert.deepEqual(readStickyMarker("no marker"), none);
});

test("a capability that is not a valid pattern fails the listing but not the read", () => {
  assert.throws(() => listStickyMarkers("plain text", "a("), SyntaxError);
  assert.equal(readStickyMarker("plain text", "a(").found, false);
  assert.throws(
    () => readStickyMarker("<!-- automation-a( -->", "a("),
    SyntaxError,
  );
});

test("step summary and sticky card render the same judge, links, and table lines", () => {
  const provenance = {
    catalogSha: "112233445566",
    resolvedModelId: "model-a",
    rubricHash: "998877665544",
  };
  const links = [
    { label: "Run", url: "https://h.test/1" },
    { label: "Bad", url: "javascript:alert(1)" },
    { label: "Log", url: "https://h.test/2" },
  ];
  const partitions = [{ partition: "a|b", outcome: "clean", summary: "ok" }];
  const shared = [
    "",
    "Judge: `model-a` (catalog `1122334`, rubric `9988776`)",
    "",
    "[Run](https://h.test/1) | [Log](https://h.test/2)",
    "",
    "| Partition | Outcome | Findings | Summary |",
    "| --- | --- | ---: | --- |",
  ];
  assert.equal(
    formatStageStepSummary({
      stage: "S",
      outcome: "pass",
      sha: "abcdef1234",
      provenance,
      links,
      partitions,
    }),
    ["### S - PASS (`abcdef1`)", ...shared, "| a\\|b | PASS | - | ok |"].join(
      "\n",
    ),
  );
  assert.equal(
    renderStickyCard({
      capability: "x",
      heading: "S",
      outcome: "pass",
      sha: "abcdef1234",
      judgeProvenance: provenance,
      links,
      partitions,
    }),
    [
      "<!-- automation-x -->",
      "### S (`abcdef1`)",
      ...shared,
      "| a\\|b | clean | - | ok |",
    ].join("\n"),
  );
  assert.equal(
    formatStageStepSummary({
      stage: "S",
      outcome: "pass",
      sha: " ",
      links: links.slice(1, 2),
      partitions: [],
    }),
    "### S - PASS",
  );
});

test("step summary keeps an outcome with a pipe inside its partition cell", () => {
  const summary = renderStageStepSummary({
    stage: "S",
    outcome: "pass",
    partitions: [
      { partition: "p1", outcome: "a|b", summary: "ok" },
      { partition: "p2", outcome: "needs-human", summary: "ok" },
    ],
  });
  assert.ok(summary.includes("| p1 | A\\|B | - | ok |"), summary);
  assert.ok(summary.includes("| p2 | NEEDS_HUMAN | - | ok |"), summary);
});
