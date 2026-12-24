import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import workflowYaml from "#scripts/workflow-yaml";

import { LANES, laneSettings } from "./lanes.mjs";
import { loadBaselines, planLanes, WEEKLY_CRON } from "./plan.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const PROMPTS = "packages/automation-core/src/capabilities";
const CODE_PROMPT = `${PROMPTS}/pull-request-review/code-review.md`;
const ROUTING = "packages/automation-core/src/shared/configuration/defaults-routing.ts";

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
const pullRequest = (changedFiles, options = {}) =>
  lanesOf({ event: "pull_request", sameRepository: true, changedFiles, ...options });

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

test("only the weekly schedule runs lanes, and only those with a baseline", () => {
  const baselines = { "security-review": baselineFor("security-review") };
  assert.deepEqual(lanesOf({ event: "schedule", schedule: WEEKLY_CRON, baselines }), [
    "security-review",
  ]);
  assert.deepEqual(lanesOf({ event: "schedule", schedule: "23 6 * * *" }), []);
});

test("a pull request runs only the lanes whose prompt, schema or cases it changes", () => {
  assert.deepEqual(pullRequest([CODE_PROMPT]), ["code-review"]);
  assert.deepEqual(
    pullRequest([`${PROMPTS}/merge-risk-classifier/merge-risk-classifier.schema.json`]),
    ["merge-risk-classifier"],
  );
  for (const name of ["positives", "negatives"]) {
    assert.deepEqual(pullRequest([`evals/pr-review/live/cases/security-review/${name}.json`]), [
      "security-review",
    ]);
  }
  assert.deepEqual(pullRequest(["evals/pr-review/live/cases/code-review/positives-2.json"]), [
    "code-review",
  ]);
  assert.deepEqual(pullRequest([CODE_PROMPT], { baselines: {} }), []);
  assert.deepEqual(pullRequest([CODE_PROMPT], { sameRepository: false }), []);
});

test("a pull request that changes only the baseline, docs or tests runs nothing", () => {
  assert.deepEqual(
    pullRequest([
      "evals/pr-review/baseline/code-review.json",
      "evals/pr-review/README.md",
      "evals/pr-review/live/plan.test.mjs",
    ]),
    [],
  );
});

test("an edit of the lane settings runs every lane, a routing edit only the lanes it moves", () => {
  assert.deepEqual(pullRequest(["evals/pr-review/live/lanes.mjs"]), [...LANES]);
  assert.deepEqual(pullRequest([ROUTING]), []);
  const other = baselineFor("code-review");
  other.settings.effort = "other";
  const baselines = { ...allBaselines, "code-review": other };
  assert.deepEqual(pullRequest([ROUTING], { baselines }), ["code-review"]);
  assert.deepEqual(pullRequest(["evals/pr-review/README.md"], { baselines }), []);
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

test("the workflow offers every lane, uses the weekly cron and listens to the settings files", () => {
  const { on, jobs } = workflowYaml.parseWorkflow(
    fs.readFileSync(path.join(ROOT, ".github/workflows/maintenance-run-review-evals.yml"), "utf8"),
  );
  assert.deepEqual(on.workflow_dispatch.inputs["live-lanes"].options, ["none", "all", ...LANES]);
  assert.ok(on.schedule.some(({ cron }) => cron === WEEKLY_CRON));
  for (const file of [ROUTING, ".github/actions/run-automation-core/levels.json"]) {
    assert.ok(on.pull_request.paths.includes(file), file);
  }
  const withSecret = Object.values(jobs)
    .flatMap(({ steps }) => steps)
    .filter((step) => JSON.stringify(step).includes("secrets."));
  assert.deepEqual(
    withSecret.map(({ run }) => /live\/run\.mjs/u.test(run)),
    [true],
  );
});
