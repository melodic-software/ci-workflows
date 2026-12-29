import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isReused,
  jobCost,
  minutesInQueue,
  quantile,
  readRuns,
  refusals,
  summarize,
  verdict,
} from "./measure-earlier-pass.mjs";

const at = (minute) => new Date(Date.UTC(2026, 11, 28, 0, minute)).toISOString();
const job = (name, seconds, label = "ubuntu-24.04", conclusion = "success") => ({
  name,
  conclusion,
  labels: [label],
  started_at: "2026-12-28T00:00:00Z",
  completed_at: new Date(Date.UTC(2026, 11, 28, 0, 0, seconds)).toISOString(),
});
const skipped = (name) => ({ name, conclusion: "skipped", labels: [] });

test("each job is billed in whole minutes at the price of its runner", () => {
  const cost = jobCost([
    job("Test", 61),
    job("CI Status", 5, "ubuntu-slim"),
    job("Core", 90, "own-runner"),
    skipped("Audit"),
  ]);
  assert.deepEqual(cost, {
    dollars: 2 * 0.006 + 0.002,
    billedMinutes: 3,
    ownMinutes: 2,
  });
});

test("a run counts as reused only when nothing but the lookup and the gate ran", () => {
  const gate = job("CI Status", 5);
  for (const name of ["Detect Earlier Pass", "CI / Detect Earlier Pass", "CI / Detect Changes"]) {
    const lookup = job(name, 5);
    assert.equal(isReused([lookup, skipped("Test"), gate]), true);
    assert.equal(isReused([lookup, job("Test", 5), gate]), false);
    assert.equal(isReused([skipped(name), job("Test", 5), gate]), false);
  }
});

const shared = [{ path: "o/shared/checks.yml@main", sha: "1" }];
const facts = () => {
  const earlier = {
    created_at: at(10),
    conclusion: "success",
    run_attempt: 1,
    referenced_workflows: shared,
  };
  return {
    queueRun: { created_at: at(20), referenced_workflows: shared },
    base: "new",
    earlier,
    commitRuns: [earlier],
    tips: [
      { timestamp: at(0), after: "old" },
      { timestamp: at(5), after: "new" },
    ],
    standardsPushes: [{ timestamp: at(9) }, { timestamp: at(21) }],
    files: ["README.md"],
  };
};

test("a queue run on the same base and the same versions could have been skipped", () => {
  assert.deepEqual(refusals(facts()), []);
  const testedSha = "a".repeat(40);
  const queueSha = "b".repeat(40);
  const sameRepo = facts();
  sameRepo.repo = "o/r";
  sameRepo.earlier.display_title = `${testedSha}: feat: test`;
  sameRepo.earlier.referenced_workflows = [
    { path: `o/r/.github/workflows/_checks.yml@${testedSha}`, sha: testedSha },
    ...shared,
  ];
  sameRepo.queueRun = {
    created_at: at(20),
    head_sha: queueSha,
    referenced_workflows: [
      { path: `o/r/.github/workflows/_checks.yml@${queueSha}`, sha: queueSha },
      ...shared,
    ],
  };
  assert.deepEqual(refusals(sameRepo), []);
  assert.deepEqual(refusals({ ...sameRepo, files: [".github/workflows/_checks.yml"] }), [
    "changes the workflow",
  ]);
});

test("a new run of an old commit still tested the base of the first run", () => {
  const state = facts();
  state.commitRuns.push({ created_at: at(3) });
  assert.deepEqual(refusals(state), ["other base"]);
});

test("each change since the earlier run is named", () => {
  const state = facts();
  state.queueRun = {
    created_at: at(71),
    referenced_workflows: [{ ...shared[0], sha: "2" }],
  };
  Object.assign(state.earlier, { conclusion: "failure", run_attempt: 2 });
  state.files = [".github/workflows/pr-require-checks.yml"];
  assert.deepEqual(refusals(state), [
    "not passed",
    "started again",
    "too old",
    "shared workflows",
    "standards",
    "changes the workflow",
  ]);
  assert.deepEqual(refusals({ ...state, earlier: undefined }), ["no run"]);
});

test("the time in the queue starts when the pull request was last added", () => {
  const nodes = [{ createdAt: at(0) }, { createdAt: at(10) }];
  assert.deepEqual(
    minutesInQueue([
      { mergedAt: at(14), timelineItems: { nodes } },
      { mergedAt: null, timelineItems: { nodes } },
      { mergedAt: at(14), timelineItems: { nodes: [] } },
    ]),
    [4],
  );
  assert.equal(quantile([5, 1, 3], 0.5), 3);
  assert.equal(quantile([], 0.5), null);
});

const passed = { conclusion: "success" };
function entry(reused, { conclusion = "success", refused = [] } = {}) {
  const jobs = reused
    ? [job("Detect Earlier Pass", 5, "ubuntu-slim"), job("CI Status", 5, "ubuntu-slim")]
    : [job("Detect Earlier Pass", 5, "ubuntu-slim"), job("Test", 100, undefined, conclusion)];
  return {
    run: { html_url: "run", created_at: at(0), updated_at: at(4), conclusion },
    jobs,
    reused,
    earlier: passed,
    cost: jobCost(jobs),
    earlierCost: reused ? jobCost([job("Test", 100)]) : null,
    refusals: refused,
  };
}
const daily = (minute, conclusion, attempt = 1) => ({
  html_url: "daily",
  status: "completed",
  created_at: at(minute),
  run_attempt: attempt,
  conclusion,
});

test("the net saving counts only dedicated lookup jobs on runs that reused nothing", () => {
  const result = summarize({
    entries: [entry(true), entry(false, { refused: ["standards"] })],
    dailyRuns: [daily(60, "success")],
    queueMinutes: [4],
    days: 7,
  });
  assert.equal(result.reusedRuns, 1);
  assert.equal(result.netSavedDollars, 0.006);
  assert.equal(result.netSavedShare, 0.25);
  assert.deepEqual(result.estimate.refusals, { standards: 1 });

  const combinedDetectChanges = {
    ...entry(false, { refused: ["standards"] }),
    jobs: [job("Detect Changes", 5, "ubuntu-slim"), job("Test", 100)],
  };
  combinedDetectChanges.cost = jobCost(combinedDetectChanges.jobs);
  const combinedResult = summarize({
    entries: [entry(true), combinedDetectChanges],
    dailyRuns: [daily(60, "success")],
    queueMinutes: [4],
    days: 7,
  });
  assert.equal(combinedResult.netSavedDollars, 0.008);
});

test("a queue run that failed after the pull request passed is listed", () => {
  const result = summarize({
    entries: [entry(false, { conclusion: "failure" })],
    dailyRuns: [],
    queueMinutes: [],
    days: 7,
  });
  assert.deepEqual(result.failedAfterPassedPullRequest, [
    { run: "run", failed: ["Test"], refusals: [] },
  ]);
  assert.equal(result.estimate.eligibleAndFailed, 1);
});

test("a failed daily run is a suspect only for the merges it is the first to check", () => {
  const suspects = (dailyRuns) =>
    summarize({ entries: [entry(true)], dailyRuns, queueMinutes: [], days: 7 }).suspects.length;
  assert.equal(suspects([daily(60, "failure")]), 1);
  assert.equal(suspects([daily(60, "cancelled"), daily(70, "failure")]), 1);
  assert.equal(suspects([daily(60, "success"), daily(70, "failure")]), 0);
  assert.equal(suspects([daily(1, "failure"), daily(60, "success")]), 0);
  assert.equal(suspects([daily(60, "success", 2)]), 1);
});

test("the rule decides", () => {
  const good = {
    reused: 20,
    notCovered: 0,
    suspects: 0,
    netShare: 0.1,
    days: 7,
  };
  assert.equal(verdict(good), "keep");
  assert.match(verdict({ ...good, netShare: 0.09 }), /^drop/u);
  assert.match(verdict({ ...good, reused: 19 }), /^extend/u);
  assert.match(verdict({ ...good, reused: 19, days: 14 }), /^drop/u);
  assert.match(verdict({ ...good, notCovered: 1 }), /^wait/u);
  assert.match(verdict({ ...good, suspects: 1, reused: 1 }), /^read/u);
});

test("a window with more runs than one search returns is read in parts", () => {
  const created = Array.from({ length: 1500 }, (_, minute) => at(minute));
  const search = (window, page) => {
    const [from, to] = window.split("..").map(Date.parse);
    const found = created.filter((day) => Date.parse(day) >= from && Date.parse(day) <= to);
    const newest = found.reverse().slice(0, 1000);
    return {
      total_count: found.length,
      workflow_runs: newest.slice((page - 1) * 100, page * 100).map((day) => ({ created_at: day })),
    };
  };
  const runs = readRuns(search, Date.parse(at(0)), Date.parse(at(1499)));
  assert.deepEqual(
    runs.map((run) => run.created_at),
    created.toReversed(),
  );
});
