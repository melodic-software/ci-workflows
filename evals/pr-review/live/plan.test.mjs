import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import actionsExpression from "#scripts/actions-expression.cjs";
import workflowYaml from "#scripts/workflow-yaml";

import { ALL_LANES, LANES, laneSettings, SPEC_LANE } from "./lanes.mjs";
import { liveJobName, loadBaselines, MONTHLY_CRON, planLanes, selectLanes } from "./plan.mjs";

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

const HEAD_SHA = "e".repeat(40);
const READY = { state: "open", draft: false, labels: [{ name: "needs-session" }] };
const HELD = { ...READY, labels: [{ name: "needs-human" }] };

function fakeGitHub({ pull = READY, runs = [] } = {}) {
  const read = (route) => {
    const { pathname, searchParams } = new URL(route, "https://api.github.com");
    const resource = pathname.replace("/repos/an-owner/a-repo/", "");
    if (resource === "pulls/7") return pull;
    if (resource === "actions/workflows/maintenance-run-review-evals.yml/runs") {
      assert.equal(searchParams.get("event"), "pull_request");
      const found = runs.filter(({ sha }) => sha === searchParams.get("head_sha"));
      return { workflow_runs: found.map((run) => ({ id: runs.indexOf(run) })) };
    }
    const id = /^actions\/runs\/(\d+)\/jobs$/u.exec(resource)?.[1];
    assert.ok(id, `unexpected request: ${route}`);
    assert.equal(searchParams.get("filter"), "all");
    return { jobs: runs[id].jobs };
  };
  return async (route) => Response.json(read(route));
}

const runOf = (conclusions, sha = HEAD_SHA) => ({
  sha,
  jobs: Object.entries(conclusions).map(([lane, conclusion]) => ({
    name: liveJobName(lane),
    conclusion,
  })),
});

async function select({ env = {}, github, changedLanes = ["code-review"] } = {}) {
  const rows = await selectLanes(
    {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "an-owner/a-repo",
      HEAD_REPOSITORY: "an-owner/a-repo",
      EVALS_DISABLED: "false",
      PULL_NUMBER: "7",
      HEAD_SHA,
      ...env,
    },
    {
      request: fakeGitHub(github),
      findChangedLanes: async () => changedLanes,
      baselines: allBaselines,
    },
  );
  return rows.map(({ lane }) => lane);
}

const refuse = async () => assert.fail("only a pull request needs its state or its changes");
const selectWithoutPullRequest = async (env) => {
  const rows = await selectLanes(
    { EVALS_DISABLED: "false", GITHUB_REPOSITORY: "an-owner/a-repo", ...env },
    { request: refuse, findChangedLanes: refuse, baselines: allBaselines },
  );
  return rows.map(({ lane }) => lane);
};

function readEvalWorkflow() {
  const file = path.join(ROOT, ".github/workflows/maintenance-run-review-evals.yml");
  return workflowYaml.parseWorkflow(fs.readFileSync(file, "utf8"));
}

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

test("a draft starts no lane", async () => {
  assert.deepEqual(await select({ github: { pull: { ...READY, draft: true } } }), []);
});

test("a pull request with the label needs-human starts no lane", async () => {
  assert.deepEqual(await select({ github: { pull: HELD } }), []);
});

test("a closed pull request starts no lane when it loses a label", async () => {
  assert.deepEqual(await select({ github: { pull: { ...READY, state: "closed" } } }), []);
});

test("a ready pull request starts the lanes it changes, whatever other labels it has", async () => {
  assert.deepEqual(await select(), ["code-review"]);
  assert.deepEqual(await select({ changedLanes: [] }), []);
});

test("a released commit starts once, after a run that started no lane", async () => {
  const whileHeld = { sha: HEAD_SHA, jobs: [{ name: "Select Live Review Evals" }] };
  assert.deepEqual(await select({ github: { pull: HELD, runs: [whileHeld] } }), []);
  assert.deepEqual(await select({ github: { runs: [whileHeld] } }), ["code-review"]);
  const afterRelease = runOf({ "code-review": null });
  assert.deepEqual(await select({ github: { runs: [whileHeld, afterRelease] } }), []);
});

test("a lane that started on the commit does not start again, unless it was cancelled", async () => {
  const changedLanes = ["code-review", "security-review"];
  const again = (...runs) => select({ changedLanes, github: { runs } });
  for (const conclusion of [null, "success", "failure", "timed_out"]) {
    assert.deepEqual(await again(runOf({ "code-review": conclusion })), ["security-review"]);
  }
  const cancelled = runOf({ "code-review": "cancelled", "security-review": "success" });
  assert.deepEqual(await again(cancelled), ["code-review"]);
  assert.deepEqual(await again(cancelled, runOf({ "code-review": "success" })), []);
  const otherCommit = runOf({ "code-review": "success" }, "f".repeat(40));
  assert.deepEqual(await again(otherCommit), changedLanes);
});

test("the monthly and the manual start do not depend on a pull request", async () => {
  const monthly = { GITHUB_EVENT_NAME: "schedule", EVENT_SCHEDULE: MONTHLY_CRON };
  assert.deepEqual(await selectWithoutPullRequest(monthly), [...LANES]);
  const manual = { GITHUB_EVENT_NAME: "workflow_dispatch", LIVE_LANES: "code-review" };
  assert.deepEqual(await selectWithoutPullRequest(manual), ["code-review"]);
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
  const { on, jobs } = readEvalWorkflow();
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

test("the workflow names the live jobs the way the plan looks them up", () => {
  const { name } = readEvalWorkflow().jobs["run-live-review-evals"];
  assert.equal(name, liveJobName(`\${{ matrix.lane }}`));
});

test("a release starts a run, and removing another label neither starts nor cancels one", () => {
  const { on, jobs } = readEvalWorkflow();
  const pushes = ["opened", "synchronize", "reopened"];
  assert.deepEqual(on.pull_request.types, [...pushes, "ready_for_review", "unlabeled"]);
  assert.match(jobs["run-pr-review-evals"].if, / && github\.event\.action != 'unlabeled' \}\}$/u);
  assert.match(
    jobs["select-live-review-evals"].if,
    /\(github\.event\.action != 'unlabeled' \|\| github\.event\.label\.name == 'needs-human'\)/u,
  );
});

test("a push cancels the lanes that a release started, and a removed label cancels nothing", () => {
  const { concurrency, jobs } = readEvalWorkflow();
  const lanes = jobs["run-live-review-evals"].concurrency;
  const readGroups = (action, runId, lane = LANES[0]) => {
    const repository = "melodic-software/ci-workflows";
    const event = {
      action,
      pull_request: { number: 7, head: { repo: { full_name: repository } } },
    };
    const github = { workflow: "Evals", run_id: runId, repository, event };
    const resolve = (expression) =>
      actionsExpression.evaluateTemplate(expression, { github, matrix: { lane } });
    return {
      run: resolve(concurrency.group),
      cancelsRun: resolve(concurrency["cancel-in-progress"]),
      lane: resolve(lanes.group),
    };
  };
  const push = readGroups("synchronize", 1);
  const release = readGroups("unlabeled", 2);
  assert.equal(lanes["cancel-in-progress"], true);
  assert.equal(release.lane, push.lane);
  assert.notEqual(release.run, push.run);
  assert.equal(release.cancelsRun, "false");
  assert.deepEqual(readGroups("synchronize", 3), push);
  assert.notEqual(readGroups("synchronize", 1, LANES[1]).lane, push.lane);
});
