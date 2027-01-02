import assert from "node:assert/strict";
import test from "node:test";

import { TEXT_NAMES, TEXT_RULES } from "../text-rules/text-rules.fixture.ts";
import {
  containsNegatedClosingKeyword,
  extractClosingIssueNumbers,
  formatFrontierStepSummary,
  formatOutcomeBadge,
  formatSeverityBadge,
  formatShortSha,
  parseStickyCardMeta,
  readStickyMarker,
  renderIssueBody,
  renderPrBriefing,
  renderPrVerdictComment,
  renderStageStepSummary,
  renderStickyCard,
  renderUnblockStickyComment,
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

test("a pull request text names each issue that it closes on a line after the last section", () => {
  assert.equal(
    renderPrBriefing(
      {
        summaryLines: ["Adds it"],
        verificationLines: ["Ran `npm test`"],
        unverified: ["Windows was not tested."],
        risk: null,
        closingRefs: ["#42", "owner/other#7", "#42", "no issue"],
      },
      TEXT_RULES,
    ),
    "## Summary\n\n- Adds it\n\n## Verification\n\n- Ran `npm test`\n\n**Unverified:** Windows was not tested.\n\n## Risk\n\nNone known\n\nCloses #42\nCloses owner/other#7",
  );
});

test("closing and negated keywords are read as GitHub and people read them", () => {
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
});

const OPENING = { summary: "The run passes again.", motivation: "Nothing merges until then." };
const SUMMARY = `## Summary\n\n${OPENING.summary}`;
const MOTIVATION = `## Motivation\n\n${OPENING.motivation}`;
const SOURCE = "Failed run: https://example.org/42";

test("an issue text gets the contract sections in their order, and its own words become the context", () => {
  assert.equal(
    renderIssueBody(
      {
        ...OPENING,
        acceptanceCriteria: "- [ ] It passes.",
        constraints: "- Keep the name.",
        outOfScope: "- Other runs.",
        text: "\nIt failed.\n",
        source: SOURCE,
      },
      TEXT_NAMES.issue,
    ),
    [
      SUMMARY,
      MOTIVATION,
      "## Acceptance criteria\n\n- [ ] It passes.",
      "## Constraints\n\n- Keep the name.",
      "## Out of scope\n\n- Other runs.",
      `## Context\n\nIt failed.\n\n${SOURCE}`,
    ].join("\n\n"),
  );
  assert.equal(
    renderIssueBody({ ...OPENING, text: "", source: SOURCE }, TEXT_NAMES.issue),
    `${SUMMARY}\n\n${MOTIVATION}\n\n## Context\n\n${SOURCE}`,
  );
});

test("an issue text that already has the sections stays as it is", () => {
  for (const text of [
    "## Summary\n\nIt works.\n\n## Motivation\n\nIt blocks.\n\n## Context\n\nIt failed.",
    "### summary\n\nIt works.\n\n### motivation\n\nIt blocks.\n\n### Context\n\nIt failed.",
    "An introduction.\n\n## Summary\n\nIt works.\n\n## Motivation\n\nIt blocks.\n\n## Context\n\nIt failed.",
    "## Summary\n\n### Result\n\nIt works.\n\n## Motivation\n\nIt blocks.\n\n## Context\n\n### Evidence\n\n- It failed.",
  ]) {
    assert.equal(renderIssueBody({ ...OPENING, text }, TEXT_NAMES.issue), text);
    assert.equal(
      renderIssueBody({ ...OPENING, text, source: SOURCE }, TEXT_NAMES.issue),
      `${text}\n\n${SOURCE}`,
    );
  }
});

test("an issue text with other sections keeps them and gets only what it lacks", () => {
  for (const [text, added] of [
    ["## Evidence\n\nIt failed.", `${SUMMARY}\n\n${MOTIVATION}`],
    ["## Summary\n\nIt failed.", MOTIVATION],
    ["## Motivation\n\nIt failed.", SUMMARY],
  ]) {
    assert.equal(
      renderIssueBody({ ...OPENING, text: text ?? "", source: SOURCE }, TEXT_NAMES.issue),
      `${added}\n\n${text}\n\n## Context\n\n${SOURCE}`,
    );
  }
});

test("a summary that readers do not see as a section does not count", () => {
  for (const text of [
    "```text\n## Summary\n\nhijack\n```",
    "## Summary\n\n<!-- the result -->\n\n## Context\n\nIt failed.",
    "## Summary\n\n_No response_",
    "## Summaries\n\nSome.",
  ]) {
    assert.ok(
      renderIssueBody({ ...OPENING, text }, TEXT_NAMES.issue).startsWith(
        `${SUMMARY}\n\n${MOTIVATION}\n\n`,
      ),
      text,
    );
  }
});

test("a work item comment loses hidden text and mentions nobody new", () => {
  assert.equal(
    sanitizeBoundedWorkItemComment("<!-- hidden -->ping @maintainer\u2014hi", 100),
    "ping @maintainer-hi",
  );
});
