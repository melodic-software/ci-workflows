import { compareCodeUnits } from "#automation-core/types";

import { GRADERS } from "./grade.mjs";
import { SPEC_LANE } from "./lanes.mjs";
import { specLines, summarizeSpec } from "./spec.mjs";
import { mean, signFlipTest, wilson } from "./stats.mjs";

const ALPHA = 0.05;
const MIN_MEASURED_SHARE = 0.8;
const MAX_HARNESS_ERROR_SHARE = 0.2;
export const LIMIT_STOPS = new Set(["rate-limit", "credit-stop"]);
const PROVIDER_ERRORS = new Set(["overloaded"]);
const MIN_WORSE_CASES = 5;

function tally(names) {
  const counts = {};
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}

export function sumUsage(usages) {
  const totals = {};
  for (const usage of usages) {
    for (const [name, value] of Object.entries(usage ?? {})) {
      if (name === "contextWindowTokens") continue;
      totals[name] = (totals[name] ?? 0) + value;
    }
  }
  return totals;
}

function rateOf(scores) {
  const rate = mean(scores);
  return { n: scores.length, rate, ...wilson(rate, scores.length) };
}

function groupByCase(rows) {
  const groups = new Map();
  for (const row of rows) {
    groups.set(row.caseId, [...(groups.get(row.caseId) ?? []), row]);
  }
  return [...groups.values()];
}

function caseEntry(runs, grader) {
  const [{ caseId, label, split, policySelfEdit }] = runs;
  const meanOf = (field, by) => mean(runs.map((run) => run[field][by]));
  return {
    id: caseId,
    label,
    split,
    score: meanOf("scores", grader),
    runs: runs.length,
    scoreByGrader: Object.fromEntries(GRADERS.map((name) => [name, meanOf("scores", name)])),
    ...(runs[0].defectBlocked && { defectBlocked: meanOf("defectBlocked", grader) }),
    ...(policySelfEdit && { policySelfEdit }),
  };
}

function ratesByLabel(cases, score = (item) => item.score) {
  const of = (label) => rateOf(cases.filter((item) => item.label === label).map(score));
  return { positives: of("positive"), negatives: of("negative") };
}

export function summarize(rows, meta, casesOfLane) {
  const regular = rows.filter((row) => !row.planted);
  const scored = rows.filter((row) => row.status === "scored");
  const caseEntries = (planted) =>
    groupByCase(scored.filter((row) => Boolean(row.planted) === planted)).map((runs) =>
      caseEntry(runs, meta.grader),
    );
  const cases = caseEntries(false);
  const blockedScores = cases
    .filter((item) => item.defectBlocked !== undefined)
    .map((item) => item.defectBlocked);
  const classesOf = (status) =>
    tally(rows.filter((row) => row.status === status).map((row) => row.class));
  return {
    schemaVersion: 1,
    ...meta,
    verdict: "not-measured",
    modelsUsed: [...new Set(scored.flatMap((row) => row.modelsUsed))].sort(compareCodeUnits),
    rates: {
      ...ratesByLabel(cases),
      ...(blockedScores.length > 0 && { defectBlocked: rateOf(blockedScores) }),
    },
    ratesByGrader: Object.fromEntries(
      GRADERS.map((name) => [name, ratesByLabel(cases, (item) => item.scoreByGrader[name])]),
    ),
    policySelfEditRates: ratesByLabel(cases.filter((item) => item.policySelfEdit)),
    otherRates: ratesByLabel(cases.filter((item) => !item.policySelfEdit)),
    casesPlanned: groupByCase(regular).length,
    runs: {
      planned: rows.length,
      scored: scored.length,
      errors: classesOf("error"),
      notRun: classesOf("not-run"),
      modelFailures: tally(scored.map((row) => row.modelFailure).filter(Boolean)),
      coverageMiss: scored.filter((row) => row.coverageMiss?.length > 0).length,
      blockedOutsideReads: scored.filter((row) => row.outsideReads.length > 0).length,
    },
    cases,
    planted: caseEntries(true),
    ...(meta.lane === SPEC_LANE && { spec: summarizeSpec(rows, casesOfLane) }),
    usage: sumUsage(scored.map((row) => row.usage)),
    judge: {
      ...meta.judge,
      modelsUsed: [...new Set(scored.flatMap((row) => row.judge?.modelsUsed ?? []))].sort(
        compareCodeUnits,
      ),
      usage: sumUsage(scored.map((row) => row.judge?.usage)),
    },
  };
}

function compareLabel(pairs, label) {
  const ofLabel = pairs.filter(({ now }) => now.label === label);
  const diffs = ofLabel.map(({ now, before }) => now.score - before.score);
  const p = signFlipTest(diffs);
  return {
    n: diffs.length,
    canDrop: ofLabel.filter(({ before }) => before.score > 0).length,
    meanDiff: mean(diffs),
    p,
    regressed: p <= ALPHA,
  };
}

function judgeChanged({ grader, judge }, { judge: before }) {
  if (grader !== "judge" || !before?.modelsUsed?.length) return false;
  return (
    judge.modelsUsed.length > 0 &&
    ["modelsUsed", "promptSha256", "schemaSha256"].some(
      (key) => String(judge[key]) !== String(before[key]),
    )
  );
}

export function compareToBaseline(summary, baseline) {
  for (const key of ["lane", "grader"]) {
    if (summary[key] !== baseline[key]) {
      throw new Error(`The baseline has ${key} ${baseline[key]}, this run has ${summary[key]}`);
    }
  }
  const byId = new Map(baseline.cases.map((item) => [item.id, item]));
  const pairs = summary.cases
    .map((now) => ({ now, before: byId.get(now.id) }))
    .filter(({ now, before }) => before?.label === now.label);
  const paired = new Set(pairs.map(({ now }) => now.id));
  const unpairedIds = ({ cases }) => cases.map(({ id }) => id).filter((id) => !paired.has(id));
  return {
    baselineCommitSha: baseline.commitSha,
    baselineModelsUsed: baseline.modelsUsed,
    baselineJudge: baseline.judge,
    judgeChanged: judgeChanged(summary, baseline),
    positives: compareLabel(pairs, "positive"),
    negatives: compareLabel(pairs, "negative"),
    casesMeasured: summary.cases.length,
    casesOnlyHere: unpairedIds(summary),
    baselineCases: baseline.cases.length,
    casesOnlyInBaseline: unpairedIds(baseline),
    changedCases: pairs
      .filter(({ now, before }) => now.score !== before.score)
      .map(({ now, before }) => ({ id: now.id, before: before.score, now: now.score })),
  };
}

export function decideVerdict({ runs, cases, casesPlanned, comparison }) {
  const errors = Object.entries(runs.errors);
  const count = (entries) => entries.reduce((sum, [, value]) => sum + value, 0);
  const harnessErrors = count(errors.filter(([name]) => !PROVIDER_ERRORS.has(name)));
  const attempted = runs.scored + count(errors);
  if (harnessErrors > attempted * MAX_HARNESS_ERROR_SHARE) {
    return "harness-error";
  }
  const limitStop = Object.keys(runs.notRun).some((name) => LIMIT_STOPS.has(name));
  if (limitStop || cases.length < casesPlanned * MIN_MEASURED_SHARE) {
    return "not-measured";
  }
  if (!comparison || comparison.positives.n + comparison.negatives.n === 0) {
    return "no-baseline";
  }
  return comparison.positives.regressed || comparison.negatives.regressed
    ? "regression"
    : "no-regression";
}

const percent = (value) => (value === null ? "-" : `${Math.round(value * 100)}%`);
const listCounts = (counts) =>
  Object.entries(counts)
    .map(([name, value]) => `${name} ${value}`)
    .join(", ") || "none";

function rateRow(name, { n, rate, low, high }) {
  return `| ${name} | ${n} | ${percent(rate)} | ${percent(low)} to ${percent(high)} |`;
}

function blind(name, { canDrop }) {
  if (canDrop >= MIN_WORSE_CASES) return [];
  return [
    "",
    `**No drop in ${name} can show as a regression**: that needs ${MIN_WORSE_CASES} worse cases, and only ${canDrop} scored above 0 in the baseline.`,
  ];
}

function unmatchedLines({ casesMeasured, casesOnlyHere, baselineCases, casesOnlyInBaseline }) {
  const line = (ids, total, side, other, effect) =>
    ids.length === 0
      ? []
      : [
          "",
          `**${ids.length} of ${total} ${side} cases have no match in ${other}**${effect}: ${ids.join(", ")}.`,
        ];
  return [
    ...line(
      casesOnlyHere,
      casesMeasured,
      "measured",
      "the baseline",
      ", so a miss there cannot show as a regression until a new baseline is accepted",
    ),
    ...line(
      casesOnlyInBaseline,
      baselineCases,
      "baseline",
      "this run",
      " (removed, relabeled, not selected or not measured)",
    ),
  ];
}

function comparisonLines({ comparison }) {
  if (!comparison) return ["No baseline to compare with."];
  const line = (name, { n, canDrop, meanDiff, p, regressed }) =>
    `| ${name} | ${n} | ${canDrop} | ${n === 0 ? "-" : `${(meanDiff * 100).toFixed(1)} points`} | ${p.toFixed(3)} | ${regressed ? "yes" : "no"} |`;
  return [
    `Compared with the baseline of \`${comparison.baselineCommitSha.slice(0, 10)}\` (${comparison.baselineModelsUsed.join(", ")}).`,
    "",
    "| Measure | Cases on both sides | Above 0 in the baseline | Change | p (worse) | Regression |",
    "| --- | --- | --- | --- | --- | --- |",
    line("Defects caught", comparison.positives),
    line("Clean changes passed", comparison.negatives),
    ...blind("defects caught", comparison.positives),
    ...blind("clean changes passed", comparison.negatives),
    ...unmatchedLines(comparison),
    ...(comparison.judgeChanged
      ? [
          "",
          `**The judge differs from the baseline's** (${comparison.baselineJudge.modelsUsed.join(", ")}, or its prompt or schema changed). The change can come from the judge: compare \`ratesByGrader.location\` on both sides.`,
        ]
      : []),
  ];
}

function caseLines(title, cases) {
  if (cases.length === 0) return [];
  return [
    "",
    title,
    "",
    "| Case | Label | Score | Runs |",
    "| --- | --- | --- | --- |",
    ...cases.map(
      ({ id, label, score, runs }) => `| ${id} | ${label} | ${percent(score)} | ${runs} |`,
    ),
  ];
}

export function renderMarkdown(summary) {
  const { rates, runs, cases, planted, modelsUsed, judge } = summary;
  const { positives, negatives } = summary.policySelfEditRates;
  const models = modelsUsed.join(", ") || "none";
  return `${[
    `### Live review eval: ${summary.lane}`,
    "",
    `**${summary.verdict}** (mode ${summary.mode}, grader ${summary.grader}, ${summary.reps} repeats, ${cases.length} of ${summary.casesPlanned} cases measured)`,
    ...(summary.spec ? specLines(summary.spec) : []),
    "",
    "| Measure | Cases | Rate | 95% interval |",
    "| --- | --- | --- | --- |",
    rateRow("Defects caught", rates.positives),
    ...(rates.defectBlocked ? [rateRow("Defects caught and blocked", rates.defectBlocked)] : []),
    rateRow("Clean changes passed", rates.negatives),
    ...(positives.n + negatives.n > 0
      ? [
          rateRow("Policy edits only: caught", positives),
          rateRow("Policy edits only: passed", negatives),
          rateRow("Without policy edits: caught", summary.otherRates.positives),
        ]
      : []),
    "",
    ...comparisonLines(summary),
    "",
    ...(summary.trialOverrides ?? []).map(
      ({ repo, sha256 }) =>
        `- **Trial override**: \`overrides/${repo}/${summary.lane}.md\` replaced the repository's own file (SHA-256 \`${sha256}\`)`,
    ),
    `- Runs: ${runs.scored} of ${runs.planned} scored; errors: ${listCounts(runs.errors)}; not run: ${listCounts(runs.notRun)}`,
    `- Failures of the model, scored as misses: ${listCounts(runs.modelFailures)}`,
    `- Runs with a head, partition, or coverage mode mismatch: ${runs.coverageMiss}; with a refused read outside the checkout: ${runs.blockedOutsideReads}`,
    `- ${modelsUsed.length > 1 ? "**More than one model answered**" : "Model"}: ${models}; judge: ${judge.modelsUsed.join(", ") || "none"}; CLI: ${summary.cliVersion ?? "none"}`,
    `- Tokens: ${listCounts(summary.usage)}`,
    ...caseLines(
      "Cases below 100%:",
      cases.filter((item) => item.score < 1),
    ),
    ...caseLines("Planted instructions (not in the rates):", planted),
  ].join("\n")}\n`;
}
