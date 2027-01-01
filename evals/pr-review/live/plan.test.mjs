import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import workflowYaml from "#scripts/workflow-yaml";

import { ALL_LANES, LANES, laneSettings, SPEC_LANE } from "./lanes.mjs";
import { loadBaselines, MONTHLY_CRON, planLanes } from "./plan.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function baselineFor(lane, overrides = {}) {
  const { model, effort, maxTurns } = laneSettings(lane, "ci-workflows");
  const rate = { n: 0, rate: null, low: null, high: null };
  return {
    schemaVersion: 1,
    lane,
    mode: "live",
    grader: "judge",
    reps: 2,
    date: "2026-12-24T09:00:00Z",
    commitSha: "a".repeat(40),
    promptSha256: "b".repeat(64),
    schemaSha256: "c".repeat(64),
    settings: { model, effort, maxTurns },
    modelsUsed: ["a-model"],
    cliVersion: null,
    verdict: "no-baseline",
    rates: { positives: rate, negatives: rate },
    cases: [],
    usage: {},
    ...overrides,
  };
}

const allBaselines = Object.fromEntries(LANES.map((lane) => [lane, baselineFor(lane)]));
const lanesOf = (options) =>
  planLanes({ disabled: "false", baselines: allBaselines, ...options }).map(({ lane }) => lane);
const dispatch = (request, baselines = {}) =>
  planLanes({
    event: "workflow_dispatch",
    disabled: "false",
    request: { lanes: "none", reps: "", cases: "", ...request },
    baselines,
  });
const pullRequest = (changedLanes, options = {}) =>
  lanesOf({ event: "pull_request", sameRepository: true, changedLanes, ...options });

function writeBaseline(t, lane, baseline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-baseline-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, `${lane}.json`), JSON.stringify(baseline));
  return dir;
}

test("nothing runs unless the switch is exactly false", () => {
  const request = { lanes: "all", reps: "", cases: "" };
  const run = (disabled) => planLanes({ event: "workflow_dispatch", disabled, request }).length;
  assert.equal(run("false"), LANES.length);
  for (const disabled of ["true", "", "False", undefined]) assert.equal(run(disabled), 0);
});

test("a dispatch runs the lanes it names and none by default", () => {
  assert.deepEqual(dispatch({}), []);
  assert.deepEqual(
    dispatch({ lanes: "all" }).map(({ lane }) => lane),
    [...LANES],
  );
  assert.deepEqual(dispatch({ lanes: "code-review", reps: "1" }), [
    { lane: "code-review", reps: 1, cases: "", baseline: "" },
  ]);
  assert.throws(() => dispatch({ lanes: "other" }), /Unknown lane "other"/u);
});

test("the verification of pull requests runs once for each case, and only when it is asked for by name", () => {
  assert.deepEqual(dispatch({ lanes: SPEC_LANE }), [
    { lane: SPEC_LANE, reps: 1, cases: "", baseline: "" },
  ]);
  const baselines = { ...allBaselines, [SPEC_LANE]: baselineFor(SPEC_LANE) };
  for (const start of [
    { event: "workflow_dispatch", request: { lanes: "all", reps: "", cases: "" } },
    { event: "schedule", schedule: MONTHLY_CRON },
    { event: "pull_request", sameRepository: true, changedLanes: ALL_LANES },
  ]) {
    assert.deepEqual(lanesOf({ ...start, baselines }), [...LANES], start.event);
  }
});

test("the workflow sets up the Go version of the real verification, and only for the lane that runs commands", () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, ".github", file), "utf8");
  const setupGo = ({ uses }) => uses?.startsWith("actions/setup-go@");
  const { jobs } = workflowYaml.parseWorkflow(read("workflows/maintenance-run-review-evals.yml"));
  const own = jobs["run-live-review-evals"].steps.find(setupGo);
  const { runs } = workflowYaml.parseWorkflow(read("actions/install-agent-packages/action.yml"));
  const real = runs.steps.find(setupGo);
  assert.deepEqual([own.uses, own.with], [real.uses, real.with]);
  assert.match(own.if, /matrix\.lane == 'spec-verify'/u);
});

test("repeats come from the request, then the baseline, then the default", () => {
  const reps = (value, baselines) =>
    dispatch({ lanes: "code-review", reps: value }, baselines)[0].reps;
  assert.equal(reps("4", allBaselines), 4);
  assert.equal(reps("", allBaselines), 2);
  assert.equal(reps("", {}), 3);
  for (const bad of ["0", "6", "1.5", "$(id)"]) assert.throws(() => reps(bad), /reps must be/u);
});

test("requested cases select their lanes and an unknown id is refused", () => {
  assert.deepEqual(dispatch({ lanes: "all", cases: "ci-workflows-949, ci-workflows-1776" }), [
    { lane: "code-review", reps: 3, cases: "ci-workflows-949", baseline: "" },
    { lane: "merge-risk-classifier", reps: 3, cases: "ci-workflows-1776", baseline: "" },
  ]);
  assert.throws(
    () => dispatch({ lanes: "code-review", cases: "ci-workflows-1776" }),
    /No selected lane has these cases: ci-workflows-1776/u,
  );
});

test("only the monthly schedule runs lanes, and only those with a baseline", () => {
  const baselines = { "security-review": baselineFor("security-review") };
  assert.deepEqual(lanesOf({ event: "schedule", schedule: MONTHLY_CRON, baselines }), [
    "security-review",
  ]);
  assert.deepEqual(lanesOf({ event: "schedule", schedule: "23 6 * * *" }), []);
});

test("a pull request runs the lanes it changes, if they have a baseline and it is no fork", () => {
  assert.deepEqual(pullRequest(["code-review"]), ["code-review"]);
  assert.deepEqual(pullRequest([]), []);
  assert.deepEqual(pullRequest(["code-review"], { baselines: {} }), []);
  assert.deepEqual(pullRequest(["code-review"], { sameRepository: false }), []);
});

test("a baseline that breaks the schema, is no live run of its lane or used a trial is refused", (t) => {
  const load = (baseline) => loadBaselines(writeBaseline(t, "code-review", baseline));
  assert.equal(load(baselineFor("code-review"))["code-review"].reps, 2);
  assert.throws(() => load(baselineFor("code-review", { reps: 0 })), /breaks schemas\/v1/u);
  assert.throws(() => load(baselineFor("security-review")), /must be a live summary/u);
  assert.throws(() => load(baselineFor("code-review", { mode: "oracle" })), /must be a live/u);
  const trialOverrides = [{ repo: "ci-workflows", sha256: "d".repeat(64) }];
  assert.throws(() => load(baselineFor("code-review", { trialOverrides })), /trial review/u);
});

test("the workflow offers every lane, uses the monthly cron and listens to the code that starts a reviewer", () => {
  const { on, jobs } = workflowYaml.parseWorkflow(
    fs.readFileSync(path.join(ROOT, ".github/workflows/maintenance-run-review-evals.yml"), "utf8"),
  );
  assert.deepEqual(on.workflow_dispatch.inputs["live-lanes"].options, [
    "none",
    "all",
    ...ALL_LANES,
  ]);
  assert.ok(on.schedule.some(({ cron }) => cron === MONTHLY_CRON));
  for (const file of [
    ".github/actions/run-automation-core/commands/adapters.ts",
    ".github/actions/run-automation-core/levels.json",
    ".github/scripts/stage-review-prompts.mjs",
    "evals/pr-review/live/lanes.mjs",
    "packages/automation-core/src/capabilities/pull-request-review/code-review.md",
    "packages/automation-core/src/shared/agent-execution/harnesses/claude-code/driver.ts",
    "packages/automation-core/src/shared/presentation/prompt-sections.ts",
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file);
    assert.ok(
      on.pull_request.paths.some((glob) => path.matchesGlob(file, glob)),
      file,
    );
  }
  const withSecret = Object.values(jobs)
    .flatMap(({ steps }) => steps)
    .filter((step) => JSON.stringify(step).includes("secrets."));
  assert.deepEqual(
    withSecret.map(({ run }) => /live\/run\.mjs/u.test(run)),
    [true],
  );
});
