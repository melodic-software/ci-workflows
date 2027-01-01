"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTION = "$/.github/actions/download-shared-files";
const SCRIPT = "agent-stage-describe-shared-files.sh";
const DISPATCH = path.join(__dirname, "../actions/run-automation-script/dispatch-bash.sh");
const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));

const agentSteps = readYaml("workflows/_execute-agent.yml").jobs["run-agent"].steps;
const download = agentSteps.find(({ uses }) => uses === ACTION);
const tell = agentSteps.find((step) => step.with?.script === SCRIPT);
const contextSteps = readYaml("actions/collect-pr-review-context/action.yml").runs.steps;
const compare = contextSteps.find(({ uses }) => uses === ACTION);

test("every stage gets the shared files with its checkout, with or without a shell", () => {
  const jobs = fs
    .globSync("workflows/*.yml", { cwd: path.join(__dirname, "..") })
    .flatMap((file) => Object.values(readYaml(file).jobs ?? {}))
    .filter(({ uses }) => uses?.endsWith("/_partitioned-agent-stage.yml"));
  const stages = ["verify", "draft-pr"].flatMap((mode) =>
    jobs.map((job) =>
      evaluateTemplate(job.with.stage, { needs: { "resolve-ad-hoc": { outputs: { mode } } } }),
    ),
  );
  for (const stage of ["ad-hoc", "ad-hoc-draft", "work-implementation", "code-review"]) {
    assert.ok(stages.includes(stage), stage);
  }
  const runsFor = (stage, outcome) =>
    evaluate(download.if, { inputs: { stage }, steps: { checkout: { outcome } } });
  for (const stage of stages) {
    assert.equal(runsFor(stage, "success"), true, stage);
    assert.equal(runsFor(stage, "skipped"), false, stage);
  }
});

test("a target chosen by the pull request cannot reach the trusted context folder", () => {
  const cleared = agentSteps.findIndex(({ run }) => run === "rm -rf .automation-context");
  assert.ok(cleared > agentSteps.indexOf(download));
});

test("a failure around the shared files does not stop the agent", () => {
  for (const step of [download, compare, tell]) assert.equal(step["continue-on-error"], true);
});

function stageComparison(outcome) {
  const temporary = makeTemporaryDirectory("review-context-");
  const folders = ["pr-context", "pr-partitions"].map((name) => path.join(temporary, name));
  for (const folder of folders) fs.mkdirSync(folder);
  const contexts = { runner: { temp: temporary }, steps: { [compare.id]: { outcome } } };
  for (const step of contextSteps.slice(contextSteps.indexOf(compare) + 1)) {
    if (!evaluate(step.if, contexts)) continue;
    const env = Object.entries(step.env).map(([key, value]) => [
      key,
      evaluateTemplate(value, contexts),
    ]);
    execFileSync("bash", ["-c", step.run], { env: { ...process.env, ...Object.fromEntries(env) } });
  }
  return folders;
}

function tellAgent(outcome, found, context) {
  const steps = { "shared-files": { outcome, outputs: { found } } };
  if (!evaluate(tell.if, { steps })) return null;
  const checkout = makeTemporaryDirectory("agent-shared-files-");
  if (context) fs.cpSync(context, path.join(checkout, ".automation-context"), { recursive: true });
  execFileSync("bash", [DISPATCH], {
    cwd: checkout,
    env: {
      ...process.env,
      AUTOMATION_SCRIPT: tell.with.script,
      SHARED_FILES_OUTCOME: evaluate(tell.env.SHARED_FILES_OUTCOME, { steps }),
    },
  });
  return fs.readFileSync(path.join(checkout, ".automation-context/shared-files.md"), "utf8");
}

test("the agent learns where the shared files are, or that they are missing", () => {
  assert.match(tellAgent("success", "true"), /are in the folder/u);
  assert.match(tellAgent("failure", "true"), /are missing or incomplete/u);
  assert.match(tellAgent("failure", undefined), /are missing or incomplete/u);
  assert.equal(tellAgent("success", "false"), null);
  assert.equal(tellAgent("skipped", undefined), null);
});

test("the reviewing agent learns that the comparison of the shared files is missing, and why", () => {
  for (const [outcome, reason] of [
    [
      "failure",
      /could not be shown, because the step that compares them failed or ran out of time/u,
    ],
    ["skipped", /could not be shown, because the step that compares them was skipped/u],
  ]) {
    for (const context of stageComparison(outcome)) {
      const told = tellAgent("success", "true", context);
      assert.match(told, reason);
      assert.match(told, /are in the folder/u);
    }
  }
  for (const context of stageComparison("success")) {
    assert.doesNotMatch(tellAgent("success", "true", context), /could not be shown/u);
  }
});
