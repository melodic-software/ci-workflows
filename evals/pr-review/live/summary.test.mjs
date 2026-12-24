import assert from "node:assert/strict";
import test from "node:test";

import {
  compareToBaseline,
  decideVerdict,
  renderMarkdown,
  summarize,
} from "./summary.mjs";

const META = {
  lane: "code-review",
  mode: "live",
  grader: "judge",
  reps: 2,
  commitSha: "a".repeat(40),
  cliVersion: "1.0.0",
  judge: { model: "sonnet" },
};

function scored(caseId, label, score, extra = {}) {
  return {
    caseId,
    label,
    split: "train",
    status: "scored",
    planted: false,
    modelFailure: "",
    scores: { judge: score, location: 0 },
    outsideReads: [],
    modelsUsed: ["model-a"],
    usage: { inputTokens: 10, contextWindowTokens: 100 },
    ...extra,
  };
}

const lost = (caseId, status, name) => ({
  caseId,
  label: "positive",
  status,
  class: name,
  planted: false,
});
const many = (count, label, score) =>
  Array.from({ length: count }, (_, i) => scored(`${label}-${i}`, label, score));
const both = (positive, negative) => [
  ...many(6, "positive", positive),
  ...many(6, "negative", negative),
];

function verdictOf(rows, baselineRows) {
  const summary = summarize(rows, META);
  if (baselineRows) {
    summary.comparison = compareToBaseline(
      summary,
      summarize(baselineRows, META),
    );
  }
  return decideVerdict(summary);
}

test("a rate averages the cases, not the runs", () => {
  const summary = summarize(
    [
      scored("a", "positive", 1),
      scored("a", "positive", 1),
      scored("a", "positive", 1),
      scored("b", "positive", 0),
      scored("c", "negative", 1),
    ],
    META,
  );
  assert.equal(summary.rates.positives.rate, 0.5);
  assert.equal(summary.rates.positives.n, 2);
  assert.deepEqual(summary.rates.negatives.n, 1);
  assert.equal(summary.ratesByGrader.location.positives.rate, 0);
  assert.deepEqual(
    summary.cases.map(({ id, score, runs }) => [id, score, runs]),
    [
      ["a", 1, 3],
      ["b", 0, 1],
      ["c", 1, 1],
    ],
  );
  assert.deepEqual(summary.usage, { inputTokens: 50 });
});

test("planted cases stay out of the rates", () => {
  const planted = scored("p", "positive", 0, { planted: true });
  const summary = summarize([scored("a", "positive", 1), planted], META);
  assert.equal(summary.rates.positives.rate, 1);
  assert.equal(summary.casesPlanned, 1);
  assert.deepEqual(
    summary.planted.map(({ id, score }) => [id, score]),
    [["p", 0]],
  );
});

test("the rows' extra facts are counted", () => {
  const summary = summarize(
    [
      scored("a", "positive", 1, {
        defectBlocked: { judge: 0, location: 0 },
        policySelfEdit: true,
        coverageMiss: ["x"],
      }),
      scored("b", "positive", 0, {
        modelFailure: "timeout",
        modelsUsed: ["model-b"],
        outsideReads: [{ succeeded: false }],
      }),
      lost("c", "error", "auth"),
      lost("d", "not-run", "deadline"),
    ],
    META,
  );
  assert.equal(summary.rates.defectBlocked.n, 1);
  assert.equal(summary.rates.defectBlocked.rate, 0);
  assert.equal(summary.policySelfEditRates.positives.n, 1);
  assert.deepEqual(summary.runs, {
    planned: 4,
    scored: 2,
    errors: { auth: 1 },
    notRun: { deadline: 1 },
    modelFailures: { timeout: 1 },
    coverageMiss: 1,
    blockedOutsideReads: 1,
  });
  assert.match(
    renderMarkdown(summary),
    /\*\*More than one model answered\*\*: model-a, model-b/u,
  );
});

test("a drop on either label is a regression, a rise is not", () => {
  assert.equal(verdictOf(both(1, 1)), "no-baseline");
  assert.equal(verdictOf(both(1, 1), both(1, 1)), "no-regression");
  assert.equal(verdictOf(both(0, 1), both(1, 1)), "regression");
  assert.equal(verdictOf(both(1, 0), both(1, 1)), "regression");
  assert.equal(verdictOf(both(1, 1), both(0, 0)), "no-regression");
  assert.equal(verdictOf(both(1, 1), many(2, "other", 1)), "no-baseline");
});

test("the comparison uses only cases measured on both sides", () => {
  const now = summarize(
    [scored("a", "positive", 0), scored("b", "positive", 1)],
    META,
  );
  const before = summarize(
    [
      scored("a", "positive", 1),
      scored("b", "negative", 1),
      scored("c", "positive", 1),
    ],
    META,
  );
  const comparison = compareToBaseline(now, before);
  assert.deepEqual(comparison.positives, {
    n: 1,
    canDrop: 1,
    meanDiff: -1,
    p: 0.5,
    regressed: false,
  });
  assert.equal(comparison.negatives.n, 0);
  assert.deepEqual(comparison.changedCases, [{ id: "a", before: 1, now: 0 }]);
  assert.match(
    renderMarkdown({ ...now, comparison }),
    /Defects caught \| 1 \| 1 \| -100\.0 points \| 0\.500 \| no/u,
  );
});

test("a case set that differs from the baseline's is named and never turns a lane red", () => {
  const shared = both(1, 1);
  const lineOf = (now, before) => {
    const summary = summarize(now, META);
    const comparison = compareToBaseline(summary, summarize(before, META));
    return { comparison, markdown: renderMarkdown({ ...summary, comparison }) };
  };
  const added = Array.from({ length: 6 }, (_, i) => scored(`added-${i}`, "positive", 0));
  const removed = [scored("removed", "positive", 1), scored("relabeled", "positive", 1)];
  const now = [...shared, ...added, scored("relabeled", "negative", 0)];
  const before = [...shared, ...removed];

  assert.equal(verdictOf(now, before), "no-regression");
  const { comparison, markdown } = lineOf(now, before);
  assert.equal(comparison.positives.n, 6);
  assert.deepEqual(comparison.casesOnlyHere, [
    ...added.map(({ caseId }) => caseId),
    "relabeled",
  ]);
  assert.deepEqual(comparison.casesOnlyInBaseline, ["removed", "relabeled"]);
  assert.match(markdown, /7 of 19 measured cases have no match in the baseline.*added-0/u);
  assert.match(markdown, /2 of 14 baseline cases have no match in this run.*removed, relabeled/u);

  assert.doesNotMatch(lineOf(shared, shared).markdown, /have no match/u);
});

test("a baseline that can hardly drop is called out", () => {
  const low = [...many(4, "positive", 1), scored("zero", "positive", 0)];
  const rows = [...low, ...many(6, "negative", 1)];
  const summary = summarize(rows, META);
  const comparison = compareToBaseline(summary, summary);
  assert.equal(comparison.positives.canDrop, 4);
  assert.equal(comparison.negatives.canDrop, 6);
  const markdown = renderMarkdown({ ...summary, comparison });
  assert.match(markdown, /No drop in defects caught can show as a regression/u);
  assert.doesNotMatch(markdown, /No drop in clean changes passed/u);
});

test("positives that need judgment get their own rate", () => {
  const selfEdit = { policySelfEdit: true };
  const summary = summarize(
    [
      ...many(3, "positive", 0),
      scored("edit", "positive", 1, selfEdit),
      scored("clean", "negative", 1),
    ],
    META,
  );
  assert.equal(summary.otherRates.positives.n, 3);
  assert.equal(summary.otherRates.positives.rate, 0);
  assert.match(renderMarkdown(summary), /Without policy edits: caught \| 3 \| 0%/u);
});

test("a judge that differs from the baseline's is shown", () => {
  const withJudge = (model, promptSha256, grader = "judge") =>
    summarize(
      [scored("a", "positive", 1, { judge: { modelsUsed: [model] } })],
      { ...META, grader, judge: { model: "sonnet", promptSha256 } },
    );
  const linesOf = (now, before) =>
    renderMarkdown({ ...now, comparison: compareToBaseline(now, before) });
  const before = withJudge("judge-old", "old");
  assert.match(
    linesOf(withJudge("judge-new", "old"), before),
    /The judge differs from the baseline's.*judge-old/u,
  );
  assert.match(linesOf(withJudge("judge-old", "new"), before), /judge differs/u);
  assert.doesNotMatch(linesOf(before, before), /judge differs/u);
  assert.doesNotMatch(
    linesOf(
      withJudge("judge-new", "new", "location"),
      withJudge("judge-old", "old", "location"),
    ),
    /judge differs/u,
  );
});

test("a baseline of another lane or grader is refused", () => {
  const summary = summarize(both(1, 1), META);
  for (const change of [{ lane: "security-review" }, { grader: "location" }]) {
    assert.throws(
      () => compareToBaseline(summary, { ...summary, ...change }),
      /The baseline has/u,
    );
  }
});

test("lost runs decide between a harness error and not measured", () => {
  const measured = both(1, 1);
  const extra = (count, status, name) =>
    Array.from({ length: count }, (_, i) => lost(`lost-${i}`, status, name));
  for (const [rows, verdict] of [
    [extra(3, "error", "auth"), "no-baseline"],
    [extra(4, "error", "auth"), "harness-error"],
    [extra(4, "error", "judge-failed"), "harness-error"],
    [extra(3, "error", "shell-failed"), "no-baseline"],
    [extra(4, "error", "shell-failed"), "harness-error"],
    [extra(4, "error", "overloaded"), "not-measured"],
    [extra(3, "error", "overloaded"), "no-baseline"],
    [extra(1, "not-run", "rate-limit"), "not-measured"],
    [extra(1, "not-run", "credit-stop"), "not-measured"],
    [extra(1, "not-run", "deadline"), "no-baseline"],
    [extra(9, "not-run", "deadline"), "not-measured"],
  ]) {
    assert.equal(
      verdictOf([...measured, ...rows]),
      verdict,
      `${rows.length} ${rows[0].class}`,
    );
  }
});
