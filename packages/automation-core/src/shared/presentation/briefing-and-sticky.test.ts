import assert from "node:assert/strict";
import test from "node:test";

import {
  listStickyMarkers,
  readStickyMarker,
  renderPrBriefing,
  renderPrVerdictComment,
  renderStageStepSummary,
  renderStickyCard,
} from "./index.ts";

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
    assert.equal(readStickyMarker(long, "review-pull-request").source, "automation");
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
  "Fixes [#12](https://github.com/acme/demo/issues/12)",
  "Fixes [the leak][1]",
  "Fixes <https://github.com/acme/demo/issues/12>",
  'Fixes <a href="https://github.com/acme/demo/issues/12">it</a>',
  "Fixes www.github.com/acme/demo/issues/12",
  "Fixes : #12",
]) {
  test(`renderPrBriefing closes no issue named in its text: ${text}`, () => {
    const briefing = renderPrBriefing({
      noIssueReason: "fixture run.",
      summaryLines: [text],
      fixLines: [text],
      verificationLines: [text],
      relatedNotes: [text],
    });
    assert.doesNotMatch(briefing, /(?:closes?|fix(?:es)?|resolved)[^a-z\u200B\n]/iu);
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
      noIssueReason: "fixture run.",
      summaryLines: [],
      fixLines: [],
      verificationLines: [`Ran ${command} for #12`],
    });
    assert.ok(briefing.includes(command));
  });
}

for (const text of ["Fi**xes** #12", "F<b>ix</b>es #12", "Fi\u{AD}xes #12", "Fi_xe_s [x](y)"]) {
  test(`renderPrBriefing closes nothing with a closing word in parts: ${text}`, () => {
    const briefing = renderPrBriefing({
      noIssueReason: "fixture run.",
      summaryLines: [text],
      fixLines: [],
      verificationLines: [],
    });
    const read = briefing.replaceAll(/[*_\u{AD}]|<[^>]*>/gu, "");
    assert.doesNotMatch(read, /fixes/iu);
    assert.match(read.replaceAll("\u{200B}", ""), /^- Fixes /mu);
  });
}

test("renderPrBriefing keeps an address that contains a closing word", () => {
  const address = "https://example.com/docs/fix-guide/close.html#top";
  const briefing = renderPrBriefing({
    noIssueReason: "fixture run.",
    summaryLines: [`See ${address}`],
    fixLines: [],
    verificationLines: [],
  });
  assert.ok(briefing.includes(address));
});

test("renderPrBriefing shows character references as written", () => {
  const briefing = renderPrBriefing({
    noIssueReason: "fixture run.",
    summaryLines: ["Part of &#x23;12 and &num;12, a < b --> c"],
    fixLines: [],
    verificationLines: [],
  });
  assert.doesNotMatch(briefing, /&(?:#|num)/u);
  assert.ok(briefing.includes("a < b --&gt; c"));
});

test("renderPrBriefing keeps its own closing references and plain text", () => {
  const briefing = renderPrBriefing({
    noIssueReason: "fixture run.",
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
  assert.throws(() => readStickyMarker("<!-- automation-a( -->", "a("), SyntaxError);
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
    renderStageStepSummary({
      stage: "S",
      outcome: "pass",
      sha: "abcdef1234",
      provenance,
      links,
      partitions,
    }),
    ["### S - PASS (`abcdef1`)", ...shared, "| a\\|b | PASS | - | ok |"].join("\n"),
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
    ["<!-- automation-x -->", "### S (`abcdef1`)", ...shared, "| a\\|b | clean | - | ok |"].join(
      "\n",
    ),
  );
  assert.equal(
    renderStageStepSummary({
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
