import assert from "node:assert/strict";
import test from "node:test";

import {
  containsNegatedClosingKeyword,
  extractClosingIssueNumbers,
  formatFrontierStepSummary,
  formatOutcomeBadge,
  formatSeverityBadge,
  formatShortSha,
  MAX_PR_BRIEFING_LINES,
  parsePrTemplateSections,
  parseStickyCardMeta,
  readStickyMarker,
  renderIssueBody,
  renderPrBriefing,
  renderPrVerdictComment,
  renderStageStepSummary,
  renderStickyCard,
  renderUnblockStickyComment,
  resolvePrTemplateMarkdown,
  sanitizeBoundedWorkItemComment,
  shouldExpandStickyDetails,
  stripBiDiControlChars,
} from "./index.ts";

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
    assert.equal(stripBiDiControlChars(`a${removed}b`), "ab", first.toString(16));
    const after = String.fromCodePoint(last + 1);
    assert.equal(stripBiDiControlChars(after), after, last.toString(16));
    const before = String.fromCodePoint(Math.max(first - 1, 1));
    assert.equal(stripBiDiControlChars(before), before, first.toString(16));
  }
  assert.equal(stripBiDiControlChars("\uD800x\uDC00\u{1F600}"), "\uD800x\uDC00\u{1F600}");
});

test("sticky card uses automation marker, partition vocabulary, short SHA, provenance, and failure-only <details open>", () => {
  assert.equal(formatShortSha("abcdef1234567890"), "abcdef1");
  assert.equal(shouldExpandStickyDetails("pass"), false);
  assert.equal(shouldExpandStickyDetails("clean"), false);
  assert.equal(shouldExpandStickyDetails("fail"), true);
  assert.equal(shouldExpandStickyDetails("blocked"), true);
  assert.equal(shouldExpandStickyDetails("needs-human"), true);
  assert.equal(shouldExpandStickyDetails("hold"), true);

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
    partitions: [{ partition: "part-1", outcome: "pass", findingsCount: 0, summary: "All good" }],
    links: [{ label: "Workflow Run", url: "https://github.com/org/repo/actions/runs/1" }],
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
  assert.equal(parseStickyCardMeta(passCard, "review-pull-request").sha, "abcdef1234567890");

  const nonCanonical = [
    "<!-- non-canonical-verdict -->",
    "<!-- non-canonical-verdict:v1 sha=deadbeef outcome=pass -->",
    "### Verdict",
  ].join("\n");
  const parsedOther = readStickyMarker(nonCanonical, "review-pull-request");
  assert.equal(parsedOther.found, false);
  assert.equal(parsedOther.source, "none");
  assert.deepEqual(parseStickyCardMeta(nonCanonical, "review-pull-request"), {});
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

  const input = {
    stage: "Review Pull Request",
    outcome: "fail",
    sha: "1234567890abcdef",
    findingsCount: 2,
    durationMs: 420,
    detailsBody: "Two issues found.",
  };
  const summary = renderStageStepSummary(input);
  assert.match(summary, /FAIL/);
  assert.match(summary, /`1234567`/);
  assert.match(summary, /<details open>/);

  const frontier = formatFrontierStepSummary({
    heading: "Merge Queue Frontier",
    entries: [{ prNumber: 42, state: "ready", title: "Fix #10", reason: "Clean" }],
  });
  assert.match(frontier, /#42/);
});

test("PR briefing enforces <= 40 lines and PR template respects closing and negated keywords", () => {
  const longInput = Array.from({ length: 45 }, (_, i) => `Summary item ${i}`);
  const briefing = renderPrBriefing({
    noIssueReason: "fixture run.",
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
  assert.deepEqual(
    extractClosingIssueNumbers("Closes: #30\nCLOSES: #31\nFixes: o/r#32\nDo not close: #33"),
    ["#30", "#31", "o/r#32"],
  );
  assert.deepEqual(
    extractClosingIssueNumbers(
      'See <a\nhref="https://e.example">this</a>, not `Closes #34`.\nCloses #35',
    ),
    ["#35"],
  );

  const template = "## Summary\n\n## Fix\n\n## Verification\n\n## Related\n";
  const resolved = resolvePrTemplateMarkdown(template, {
    noIssueReason: "fixture run.",
    summaryLines: ["Added sanitizer"],
    fixLines: ["Updated sticky comment renderer"],
    verificationLines: ["node --test"],
    closingRefs: ["#55"],
  });
  assert.equal(parsePrTemplateSections(template).size, 4);
  assert.deepEqual(
    extractClosingIssueNumbers(
      resolvePrTemplateMarkdown(template, {
        noIssueReason: "fixture run.",
        summaryLines: ["Fixes #12"],
        fixLines: ["Closes #13"],
        verificationLines: ["Resolves #14"],
        closingRefs: ["#55"],
      }),
    ),
    ["#55"],
  );
  assert.match(resolved, /Closes #55/);
});

const GOAL = "The run passes again.";
const SOURCE = "Failed run: https://example.org/42";

test("an issue text gets the contract sections in their order, and its own words become the context", () => {
  assert.equal(
    renderIssueBody({
      goal: GOAL,
      acceptanceCriteria: "- [ ] It passes.",
      constraints: "- Keep the name.",
      outOfScope: "- Other runs.",
      text: "\nIt failed.\n",
      source: SOURCE,
    }),
    [
      `## Goal\n\n${GOAL}`,
      "## Acceptance criteria\n\n- [ ] It passes.",
      "## Constraints\n\n- Keep the name.",
      "## Out of scope\n\n- Other runs.",
      `## Context\n\nIt failed.\n\n${SOURCE}`,
    ].join("\n\n"),
  );
  assert.equal(
    renderIssueBody({ goal: GOAL, text: "", source: SOURCE }),
    `## Goal\n\n${GOAL}\n\n## Context\n\n${SOURCE}`,
  );
});

test("an issue text that already has the sections stays as it is", () => {
  for (const text of [
    "## Goal\n\nIt works.\n\n## Context\n\nIt failed.",
    "### goal\n\nIt works.\n\n### Context\n\nIt failed.",
    "An introduction.\n\n## Goal\n\nIt works.\n\n## Context\n\nIt failed.",
    "## Goal\n\n### Result\n\nIt works.\n\n## Context\n\n### Evidence\n\n- It failed.",
  ]) {
    assert.equal(renderIssueBody({ goal: GOAL, text }), text);
    assert.equal(renderIssueBody({ goal: GOAL, text, source: SOURCE }), `${text}\n\n${SOURCE}`);
  }
});

test("an issue text with other sections keeps them and gets only what it lacks", () => {
  const text = "## Summary\n\nIt failed.";
  assert.equal(
    renderIssueBody({ goal: GOAL, text, source: SOURCE }),
    `## Goal\n\n${GOAL}\n\n${text}\n\n## Context\n\n${SOURCE}`,
  );
});

test("a goal that readers do not see as a section does not count", () => {
  for (const text of [
    "```text\n## Goal\n\nhijack\n```",
    "## Goal\n\n<!-- the result -->\n\n## Context\n\nIt failed.",
    "## Goal\n\n_No response_",
    "## Goals\n\nSome.",
  ]) {
    assert.ok(renderIssueBody({ goal: GOAL, text }).startsWith(`## Goal\n\n${GOAL}\n\n`), text);
  }
});

test("a work item comment loses hidden text and mentions nobody new", () => {
  assert.equal(
    sanitizeBoundedWorkItemComment("<!-- hidden -->ping @maintainer\u2014hi", 100),
    "ping @maintainer-hi",
  );
});
