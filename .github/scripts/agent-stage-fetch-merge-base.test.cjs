"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const DISPATCH = path.join(__dirname, "../actions/run-automation-script/dispatch-bash.sh");
const RESOLVE = path.join(__dirname, "../actions/resolve-workflow-options/resolve.ts");

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", name), "utf8"));
const render = (expression, contexts) =>
  evaluate(expression.replaceAll("matrix.partition", "inputs.partition"), contexts).replaceAll(
    "\n",
    "\\n",
  );

const agentSteps = readWorkflow("_execute-agent.yml").jobs["run-agent"].steps;
const fetchStep = agentSteps.find(
  (step) => step.with?.script === "agent-stage-fetch-merge-base.sh",
);

async function resolveAgentOptions(leg, mergeBase) {
  const { resolveWorkflowOptions } = await import(pathToFileURL(RESOLVE).href);
  const context = readWorkflow("_resolve-pr-context.yml");
  const steps = { "git-diff": { outputs: { "merge-base": mergeBase } } };
  const jobOutput = evaluate(context.jobs["resolve-pr-context"].outputs["merge-base"], { steps });
  const jobs = { "resolve-pr-context": { outputs: { "merge-base": jobOutput } } };
  const output = evaluate(context.on.workflow_call.outputs["merge-base"].value, { jobs });
  const outputs = { "merge-base": output, "stage-budgets-json": '{"spec":{}}' };
  const needs = { "resolve-pr-context": { outputs } };
  const verify = readWorkflow("review-pull-request.yml").jobs["verify-spec"].with;
  const inputs = {
    "options-json": render(verify["options-json"], { needs }),
    "stage-flags": "partitions=1",
    partition: { id: "01" },
  };
  const stage = readWorkflow("_partitioned-agent-stage.yml").jobs[leg].with;
  return resolveWorkflowOptions({ optionsJson: render(stage["options-json"], { inputs }) });
}

function checkOutPullRequest() {
  const origin = makeTemporaryDirectory("merge-base-origin-");
  git(origin, "init", "--quiet", "--initial-branch=main");
  const beforeBase = commitFiles(origin, { "app.txt": "first\n" });
  const mergeBase = commitFiles(origin, { "app.txt": "old\n" });
  git(origin, "checkout", "--quiet", "-b", "feature");
  const head = commitFiles(origin, { "app.txt": "new\n" });
  git(origin, "checkout", "--quiet", "main");
  const mainTip = commitFiles(origin, { "other.txt": "later\n" });

  const workspace = makeTemporaryDirectory("merge-base-workspace-");
  git(workspace, "init", "--quiet");
  git(workspace, "remote", "add", "origin", pathToFileURL(origin).href);
  git(workspace, "fetch", "--quiet", "--no-tags", "--depth=1", "origin", head);
  git(workspace, "checkout", "--quiet", "--detach", head);
  return { workspace, beforeBase, mergeBase, head, mainTip };
}

for (const leg of ["run-primary", "run-fallback"]) {
  test(`${leg} of the verification can read the old version of a changed file, and gets no other history`, async () => {
    const { workspace, beforeBase, mergeBase, head, mainTip } = checkOutPullRequest();
    const has = (commit) =>
      git(workspace, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")
        .split("\n")
        .includes(commit);
    assert.equal(has(mergeBase), false);

    const steps = { opts: { outputs: await resolveAgentOptions(leg, mergeBase) } };
    execFileSync("bash", [DISPATCH], {
      cwd: workspace,
      stdio: "pipe",
      env: {
        ...process.env,
        AUTOMATION_SCRIPT: fetchStep.with.script,
        GITHUB_SERVER_URL: "https://github.example.test",
        GH_TOKEN: "secret-token",
        MERGE_BASE: evaluate(fetchStep.env.MERGE_BASE, { steps }),
      },
    });

    assert.equal(git(workspace, "show", `${mergeBase}:app.txt`), "old");
    assert.deepEqual([beforeBase, mainTip].map(has), [false, false]);
    assert.equal(git(workspace, "rev-parse", "HEAD"), head);
    assert.equal(git(workspace, "status", "--porcelain"), "");
    const config = fs.readFileSync(path.join(workspace, ".git/config"), "utf8");
    assert.doesNotMatch(config, /extraheader/iu);
  });
}

test("only a verification with a checkout fetches the merge base, after the checkout and before the agent", () => {
  const runsFor = (stage, outcome) =>
    evaluate(fetchStep.if, { inputs: { stage }, steps: { checkout: { outcome } } });
  assert.equal(runsFor("spec-verify", "success"), true);
  assert.equal(runsFor("spec-verify", "skipped"), false);
  assert.equal(runsFor("code-review", "success"), false);
  const position = agentSteps.indexOf(fetchStep);
  assert.ok(position > agentSteps.findIndex(({ id }) => id === "checkout"));
  assert.ok(position < agentSteps.findIndex(({ id }) => id === "adapter"));
});

test("a merge base that cannot be fetched does not stop the verification", () => {
  assert.equal(fetchStep["continue-on-error"], true);
});
