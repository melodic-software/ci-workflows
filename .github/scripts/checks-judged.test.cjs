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

test("the lockfile check runs in every repository with a lockfile, and only there", () => {
  const settings = { opts: { outputs: { zizmor: "true" } }, detect: { outputs: { skipped: "" } } };
  for (const file of ["workflows/run-checks.yml", "workflows/_run-checks-single.yml"]) {
    const { if: condition } = Object.values(readYaml(file).jobs)
      .flatMap(({ steps = [] }) => steps)
      .flatMap((step) => step.parallel ?? [step])
      .find(({ id }) => id === "actions_lock");
    for (const [hash, expected] of [
      ["'abc'", true],
      ["''", false],
    ]) {
      const known = condition.replace("hashFiles('.github/workflows/actions.lock')", () => hash);
      assert.equal(evaluate(known, { steps: settings }), expected, file);
    }
  }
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

test("each static-analysis tool counts with the outcome that the run in its job reports", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const { STATIC_ANALYSIS_TOOLS, REPO_CODE_STATIC_ANALYSIS_TOOLS } = await import(
    "#automation-core/types"
  );
  const { outputs } = readYaml("actions/check-static-analysis/action.yml");
  const payload = path.join(makeTemporaryDirectory("tool-outcomes-payload-"), "payload.json");
  const outcomesOf = (steps) => {
    stageWorkflowPayload("checks-outcome-payload", {
      STEPS: JSON.stringify(steps),
      OUTCOME_PAYLOAD: payload,
    });
    const { outcomes } = JSON.parse(fs.readFileSync(payload, "utf8"));
    return Object.fromEntries(STATIC_ANALYSIS_TOOLS.map((tool) => [tool, outcomes[tool]]));
  };
  const outputsOfRun = (run) => ({
    outcomes: evaluate(outputs.outcomes.value, { steps: { run } }),
  });
  const reportFor = (tool) => ({
    outputs: {
      ...Object.fromEntries(
        STATIC_ANALYSIS_TOOLS.map((other) => [
          `${other}-outcome`,
          other === tool ? "failure" : "skipped",
        ]),
      ),
    },
  });
  const coreTools = STATIC_ANALYSIS_TOOLS.filter(
    (tool) => !REPO_CODE_STATIC_ANALYSIS_TOOLS.includes(tool),
  );
  for (const [id, tools] of [
    ["osv_scanner", coreTools],
    ["static_analysis", REPO_CODE_STATIC_ANALYSIS_TOOLS],
  ]) {
    const all = (outcome) =>
      Object.fromEntries(
        STATIC_ANALYSIS_TOOLS.map((tool) => [tool, tools.includes(tool) ? outcome : undefined]),
      );
    for (const tool of tools) {
      const step = { outcome: "failure", outputs: outputsOfRun(reportFor(tool)) };
      assert.deepEqual(outcomesOf({ [id]: step }), { ...all("skipped"), [tool]: "failure" });
    }
    for (const run of [{ outputs: {} }, undefined]) {
      const stopped = { outcome: "failure", outputs: outputsOfRun(run) };
      assert.deepEqual(outcomesOf({ [id]: stopped }), all("not-judged"));
    }
    assert.deepEqual(outcomesOf({ [id]: { outcome: "skipped", outputs: {} } }), all("skipped"));
  }
});

test("a static-analysis step that stops before it judged any code fails the run for every tool that is on", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const { evaluateChecksOutcome } = await import("#automation-core/checks");
  const { STATIC_ANALYSIS_TOOL_SETTINGS, STATIC_ANALYSIS_TOOLS } = await import(
    "#automation-core/types"
  );
  const { resolveRunChecksOptions } = await import(
    "../actions/resolve-run-checks-options/resolve.ts"
  );
  const { readCheckDefaults } = await import(
    "../actions/resolve-run-checks-options/check-defaults.ts"
  );
  const { outputs } = readYaml("actions/check-static-analysis/action.yml");
  const repository = makeTemporaryDirectory("stopped-analysis-");
  const runChecks = {
    ...Object.fromEntries(STATIC_ANALYSIS_TOOL_SETTINGS.map((setting) => [setting, true])),
    osvScanner: false,
    jq: false,
  };
  fs.writeFileSync(
    path.join(repository, "automation.json"),
    JSON.stringify({ schemaVersion: 1, checks: { runChecks } }),
  );
  const checkDefaults = readCheckDefaults(STANDARDS_ROOT);
  const opts = {
    outcome: "success",
    outputs: resolveRunChecksOptions({ rootDir: repository, checkDefaults }),
  };
  const payload = path.join(repository, "payload.json");
  const toolsThatAreOn = STATIC_ANALYSIS_TOOLS.filter(
    (tool) => !["osv-scanner", "jq"].includes(tool),
  );
  for (const [outcome, run] of [
    ["failure", { outputs: {} }],
    ["failure", undefined],
    ["cancelled", { outputs: {} }],
    ["success", { outputs: {} }],
  ]) {
    const stopped = {
      outcome,
      outputs: { outcomes: evaluate(outputs.outcomes.value, { steps: { run } }) },
    };
    for (const step of [stopped, { outcome, outputs: {} }]) {
      stageWorkflowPayload("checks-outcome-payload", {
        STEPS: JSON.stringify({ opts, osv_scanner: step, static_analysis: step }),
        OUTCOME_PAYLOAD: payload,
      });
      const { outcomes } = JSON.parse(fs.readFileSync(payload, "utf8"));
      assert.equal(outcomes.jq, "skipped");
      assert.equal(outcomes["osv-scanner"], "skipped");
      const evaluated = evaluateChecksOutcome({ outcomes });
      assert.equal(evaluated.outcome, "failure");
      assert.deepEqual(evaluated.failedChecks, toolsThatAreOn);
      assert.match(evaluated.failureMessage, /^Stopped before judging any code: /u);
    }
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
  return { hasFailed: status !== 0, output: fs.readFileSync(outputFile, "utf8") };
}

const REPOSITORY_WITH_FINDINGS = {
  "crlf.txt": "one\r\n",
  "tool.sh": `#!/usr/bin/env bash\n# ${"TO"}${"DO"}: later\necho ${["", "home", "someone", "file"].join("/")}\n`,
};

for (const script of [
  "check-exec-bit/check-exec-bit.sh",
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
    assert.deepEqual(scan(script, repository), { hasFailed: true, output: "judged=true\n" });
    git("rm", "--force", ...Object.keys(REPOSITORY_WITH_FINDINGS));
    assert.deepEqual(scan(script, repository), { hasFailed: false, output: "judged=true\n" });
  });
}
