import assert from "node:assert/strict";
import test from "node:test";
import {
  containsNegatedClosingKeyword,
  escapeHtmlAngles,
  escapeMarkdownTableCell,
  extractClosingIssueNumbers,
  formatFrontierStepSummary,
  formatOutcomeBadge,
  formatSeverityBadge,
  formatShortSha,
  formatStageStepSummary,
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
  replaceHiddenText,
  replaceUnshownText,
  resolvePrTemplateMarkdown,
  sanitizeBoundedWorkItemComment,
  sanitizeInlineText,
  sanitizeLinkUrl,
  sanitizeMultilineText,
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
  ["a comment split by an invisible character", "a<!-​- x -->b", `a${NOTE}b`],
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

for (const unit of ["<!--", "x<!--", "<!-->", "x<!-- -->", " \n<!-->", "-->"]) {
  test(`sanitizeBoundedWorkItemComment stays fast on repeated ${unit}`, () => {
    const body = `\u{1F534}${unit.repeat(65_000 / unit.length)}`;
    const started = performance.now();
    sanitizeBoundedWorkItemComment(body);
    assert.ok(performance.now() - started < 500);
  });
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
for (const [body, shown] of [
  ["## Steps\n\n1. Run **it**\n2. See `a_b`", "Steps\n\nRun it\nSee a_b"],
  ["- [ ] one\n- [x] two\n> three", "one\ntwo\nthree"],
  ["| a | b |\n|---|:-:|\n| c | d |", "a\nb\n\n\n\n\nc\nd"],
  ["See [the docs](docs/a.md#b) now", "See the docs now"],
  ["See [the docs][1] now\n\n[1]: https://h.test/a", "See the docs now"],
  ["Text[^1] here\n\n[^1]: A note", "Text1 here\n\nFootnotes\n\nA note"],
  ["```js\nconst a = [b_c];\n```", "const a = [b_c];"],
  ["    <?php echo 1;", "<?php echo 1;"],
  [
    `In ${SHA} of acme/demo#5 :tada: &amp; so`,
    "In 0123456 of #5 \u{1F389} & so",
  ],
  ["At https://h.test/a/pull/5 it fails", "At #5 it fails"],
  ["<details><summary>Log</summary>\n\nx\n</details>", "Log\nx"],
  ['<img width="60" height="8" alt="Image" src="https://h.test/i" />', ""],
  ["![Screenshot 2026-12-15 at 10.00.00](https://h.test/i)", ""],
  ["\u{1F534} Übung *日本語*", "\u{1F534} Übung 日本語"],
  ["", ""],
] as const) {
  test(`replaceUnshownText keeps what GitHub shows: ${body}`, () => {
    assert.equal(replaceUnshownText(body, shown), body);
  });
}

const LINE_NOTE = "[text that GitHub does not show removed]";
for (const [name, body, shown, expected] of [
  ["a line", "One\nTwo words\nThree", "One\nThree", `One\n${LINE_NOTE}\nThree`],
  ["lines in a row", "One\nTwo\nThree", "One", `One\n${LINE_NOTE}`],
  ["words in another order", "b c a d", "a b\nc d", LINE_NOTE],
  [
    "words spread over the text",
    "one :x: two",
    `one ${"z ".repeat(300)} two`,
    LINE_NOTE,
  ],
  [
    "a part in angle brackets",
    "Takes <one value> here",
    "Takes  here",
    "Takes [hidden text removed] here",
  ],
  [
    "a long image description",
    "![Some words here](https://h.test/i)",
    "",
    LINE_NOTE,
  ],
  [
    "everything without a shown text",
    "One\n\nTwo",
    "",
    `${LINE_NOTE}\n\n${LINE_NOTE}`,
  ],
] as const) {
  test(`replaceUnshownText replaces ${name}`, () => {
    assert.equal(replaceUnshownText(body, shown), expected);
  });
}

test("replaceUnshownText keeps the notes about HTML comments", () => {
  const body = replaceHiddenText("One <!-- x --> two\n<!-- y");
  assert.equal(replaceUnshownText(body, "One  two"), body);
});

for (const unit of [
  "a\n",
  "a :x: ",
  "<a href=",
  "[a]: ",
  "![",
  "b",
  "- [ ] ",
  "a/b",
  "0a",
]) {
  test(`replaceUnshownText stays fast on repeated ${unit.trim()}`, () => {
    const body = unit.repeat(65_000 / unit.length);
    const started = performance.now();
    replaceUnshownText(body, `${"ab".repeat(32_000)}z`);
    assert.ok(performance.now() - started < 1_000);
  });
}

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
