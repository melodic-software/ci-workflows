"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { STANDARDS_ROOT } = require("./standards-checkout-fixture.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const githubDirectory = path.join(__dirname, "..");
const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(githubDirectory, file), "utf8"));
const NON_SINGLE_COMPOSITE_STEP_IDS = new Set([
  "zizmor_config",
  "configuration_schemas",
  "actions_lock",
  "runner_roles",
]);
const singleChecks = [
  ...new Map(
    [
      "workflows/run-checks.yml",
      "workflows/_run-repo-code-checks.yml",
      "workflows/_run-checks-single.yml",
    ]
      .flatMap((file) => Object.values(readYaml(file).jobs))
      .flatMap(({ steps = [] }) => steps)
      .filter((step) => step.parallel || step.id === "dotnet_format")
      .flatMap((step) => step.parallel ?? [step])
      .filter((step) => Boolean(step["continue-on-error"]))
      .filter((step) => !NON_SINGLE_COMPOSITE_STEP_IDS.has(step.id))
      .map((step) => [step.id, step]),
  ).values(),
];

function judgedOutput(action, outcomeOfSteps, outputsOfSteps) {
  const { outputs, runs } = readYaml(`actions/${action}/action.yml`);
  const steps = Object.fromEntries(
    runs.steps
      .filter(({ id }) => id)
      .map(({ id }) => [id, { outcome: outcomeOfSteps, outputs: outputsOfSteps }]),
  );
  return String(evaluate(outputs.judged.value, { steps }));
}

test("every single check says whether it judged the code", () => {
  assert.ok(singleChecks.some((step) => step.id === "dotnet_format"));
  for (const { uses } of singleChecks) {
    const action = path.basename(uses);
    assert.equal(judgedOutput(action, "skipped", {}), "false", action);
    const reported = { judged: "true", "config-source": "working tree" };
    assert.equal(judgedOutput(action, "failure", reported), "true", action);
  }
});

test("a single check that judged no code reaches the evaluation under its step id", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const payload = path.join(makeTemporaryDirectory("judged-payload-"), "payload.json");
  const stopped = { outcome: "failure", outputs: { judged: "false" } };
  stageWorkflowPayload("checks-outcome-payload", {
    STEPS: JSON.stringify(Object.fromEntries(singleChecks.map(({ id }) => [id, stopped]))),
    OUTCOME_PAYLOAD: payload,
  });
  const outcomes = Object.values(JSON.parse(fs.readFileSync(payload, "utf8")).outcomes);
  assert.deepEqual(outcomes, Array(singleChecks.length).fill("not-judged"));
});

test("shared files that were not downloaded count as a failed check, and no analysis runs without them", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const payload = path.join(makeTemporaryDirectory("shared-files-payload-"), "payload.json");
  const { steps } = readYaml("workflows/_run-repo-code-checks.yml").jobs["run-repo-code-checks"];
  const { id } = steps.find(({ uses }) => uses === "$/.github/actions/download-shared-files");
  const analysis = steps.find((step) => step.id === "static_analysis");
  const staging = steps.find((step) => step.id === "stage-outcome");
  const line = staging.with["computed-outcomes"]
    .split("\n")
    .find((entry) => entry.startsWith("shared-files="));
  const expected = { success: "success", failure: "failure", skipped: "failure" };
  for (const [outcome, counted] of Object.entries(expected)) {
    const context = { steps: { [id]: { outcome } } };
    stageWorkflowPayload("checks-outcome-payload", {
      STEPS: JSON.stringify(context.steps),
      COMPUTED_OUTCOMES: `shared-files=${evaluate(line.slice("shared-files=".length), context)}`,
      OUTCOME_PAYLOAD: payload,
    });
    const { outcomes } = JSON.parse(fs.readFileSync(payload, "utf8"));
    assert.equal(outcomes["shared-files"], counted);
    assert.equal(evaluate(analysis.if, context), outcome === "success");
  }
});

test("a static-analysis run that stops before it reports an outcome judged nothing", () => {
  const { outputs } = readYaml("actions/check-static-analysis/action.yml");
  for (const [name, { value }] of Object.entries(outputs)) {
    assert.equal(evaluate(value, { steps: { run: { outputs: {} } } }), "not-judged", name);
    const reported = { steps: { run: { outputs: { [name]: "failure" } } } };
    assert.equal(evaluate(value, reported), "failure", name);
  }
});

function scan(script, cwd) {
  const outputFile = path.join(makeTemporaryDirectory("judged-output-"), "output");
  fs.writeFileSync(outputFile, "");
  const { status } = spawnSync("bash", [path.join(githubDirectory, "actions", script)], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CEILING_DIRECTORIES: path.dirname(cwd),
      GITHUB_OUTPUT: outputFile,
      EXTENSIONS: ".",
      STANDARDS_DIR: STANDARDS_ROOT,
    },
  });
  return {
    hasFailed: status !== 0,
    output: fs.readFileSync(outputFile, "utf8"),
  };
}

const REPOSITORY_WITH_FINDINGS = {
  "crlf.txt": "one\r\n",
  "tool.sh": `#!/usr/bin/env bash\n# ${"TO"}${"DO"}: later\necho ${["", "home", "someone", "file"].join("/")}\n`,
};

for (const script of [
  "check-exec-bit/check-exec-bit.sh",
  "check-machine-paths/check-machine-specific-paths.sh",
  "check-line-endings/check-eol.sh",
  "check-comment-markers/scan-tree.sh",
]) {
  test(`${script} says that it judged the code only when git could read it`, () => {
    const repository = makeTemporaryDirectory("judged-");
    for (const [file, content] of Object.entries(REPOSITORY_WITH_FINDINGS)) {
      fs.writeFileSync(path.join(repository, file), content);
    }
    assert.deepEqual(scan(script, repository), { hasFailed: true, output: "" });
    const git = (...args) => execFileSync("git", ["-C", repository, ...args], { stdio: "ignore" });
    git("init");
    git("-c", "core.autocrlf=false", "add", ".");
    fs.writeFileSync(path.join(repository, ".gitattributes"), "* text=auto\n");
    git("add", ".gitattributes");
    assert.deepEqual(scan(script, repository), {
      hasFailed: true,
      output: "judged=true\n",
    });
    git("rm", "--force", ...Object.keys(REPOSITORY_WITH_FINDINGS));
    assert.deepEqual(scan(script, repository), {
      hasFailed: false,
      output: "judged=true\n",
    });
  });
}
