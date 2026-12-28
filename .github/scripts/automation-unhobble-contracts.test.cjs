"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const REPO_ROOT = path.resolve(__dirname, "../..");

test("workflows uphold Wave 2 harness problem privacy, detect-failed-shell, and escalationEffort contracts", () => {
  const executeAgent = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/_execute-agent.yml"),
    "utf8",
  );
  assert.match(executeAgent, /if:\s*\$\{\{\s*always\(\)\s*&&\s*!cancelled\(\)\s*\}\}/u);
  assert.match(
    executeAgent,
    /run-result-file:\s*\$\{\{\s*steps\.normalize\.outputs\.run-result-file\s*\}\}/u,
  );
  assert.match(executeAgent, /"detect-failed-shell":\{6\}/u);
  assert.match(executeAgent, /contains\(steps\.opts\.outputs\.allowed-tools,\s*'Bash'\)/u);
  assert.match(executeAgent, /"harness-problems":\{21\}/u);
  assert.match(executeAgent, /"harness-problems-json":\{26\}/u);
  assert.match(executeAgent, /steps\.publish-output\.outputs\.harness-problems-json/u);

  const publishOutput = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/publish-agent-output/action.yml"),
    "utf8",
  );
  assert.doesNotMatch(publishOutput, /automation-run-result-/u);
  assert.match(
    publishOutput,
    /run: echo "::warning title=Harness problems::\$STAGE reported \$COUNT problem/u,
  );

  const analyzeTelemetry = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/analyze-telemetry.yml"),
    "utf8",
  );
  assert.doesNotMatch(analyzeTelemetry, /report-failure-issue|harness-problems/u);

  const unblockPr = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/unblock-pull-request.yml"),
    "utf8",
  );
  assert.match(unblockPr, /steps\.config\.outputs\.escalation-effort/u);

  const implementWork = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/implement-work-item.yml"),
    "utf8",
  );
  assert.match(implementWork, /deterministic-failure/u);
});

test("capability prompts contain zero retired needs-prototype references and zero ALL-CAPS MUST boosters", () => {
  const capDir = path.join(REPO_ROOT, "packages/automation-core/src/capabilities");
  const promptFiles = [];
  for (const entry of fs.readdirSync(capDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(capDir, entry.name);
    for (const file of fs.readdirSync(sub)) {
      if (file.endsWith(".md") && file !== "README.md") {
        promptFiles.push(path.join(sub, file));
      }
    }
  }
  assert.ok(promptFiles.length >= 12);
  for (const file of promptFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, /\bMUST\b/u, file);
    assert.doesNotMatch(content, /\bneeds-prototype\b/u, file);
  }
});

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const workflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8"));

test("architecture telemetry has no raw text fallback even if filtering fails", () => {
  const publish = workflow("scan-architecture.yml").jobs["publish-proposals"];
  const options = publish.steps.find(({ id }) => id === "emit-telemetry").with["options-json"];
  assert.ok(options.includes("toJSON(steps.filter.outputs.harness-problems-json)"));
  assert.ok(!options.includes("needs.run-scan.outputs.harness-problems-json"));
  for (const filtered of ["", "[]", '["public"]']) {
    const result = JSON.parse(
      evaluate(options, {
        needs: {
          "run-scan": {
            outputs: { "harness-problems-json": '["private"]', "harness-problems": "2" },
          },
        },
        steps: { filter: { outputs: { "harness-problems-json": filtered } } },
      }),
    );
    assert.equal(result["harness-problems-json"], filtered);
    assert.equal(result["harness-problems"], "2");
  }
});

for (const [file, jobId, stepId, countKey, legJob] of [
  [
    "ad-hoc-agent.yml",
    "publish-ad-hoc-result",
    "publish",
    "harness-problems-count",
    "run-ad-hoc-agent",
  ],
  ["scan-architecture.yml", "publish-proposals", "filter", "harness-problems", "run-scan"],
]) {
  test(`${file} telemetry uses the leg's problem count when its own step counted none`, () => {
    const { steps } = workflow(file).jobs[jobId];
    const options = steps.find(({ id }) => id === "emit-telemetry").with["options-json"];
    for (const [counted, leg, expected] of [
      ["", "7", "7"],
      ["0", "7", "7"],
      ["3", "7", "3"],
      ["0", "", "0"],
      ["", "", "0"],
    ]) {
      const result = JSON.parse(
        evaluate(options, {
          needs: { [legJob]: { outputs: { "harness-problems": leg } } },
          steps: { [stepId]: { outputs: { [countKey]: counted } } },
        }),
      );
      assert.equal(result["harness-problems"], expected, `${counted || "empty"}, leg ${leg}`);
    }
  });
}

test("partitioned stage always selects both problem fields from the winning leg", () => {
  const { outputs } = workflow("_partitioned-agent-stage.yml").on.workflow_call;
  const primary = { "harness-problems": "1", "harness-problems-json": '["primary"]' };
  const clean = { "harness-problems": "0", "harness-problems-json": "" };
  for (const outcome of ["", "success", "failure"]) {
    const jobs = {
      "run-primary": { outputs: primary },
      "run-fallback": { outputs: { ...clean, outcome } },
    };
    for (const [key, value] of Object.entries(outcome ? clean : primary)) {
      const actual = evaluate(outputs[key].value, { jobs });
      assert.equal(actual || "[]", value || "[]");
    }
  }
});

test("unblock forwards verifier and agent JSON to distinct inputs", () => {
  const job = workflow("unblock-pull-request.yml").jobs["publish-unblock"];
  const options = job.steps.find(({ id }) => id === "publish").with["options-json"];
  const result = JSON.parse(
    evaluate(options, {
      needs: {
        "unblock-pr": {
          outputs: { "harness-problems": "1", "harness-problems-json": '["agent"]' },
        },
        "verify-unblock": { outputs: { "harness-problems-json": '["verifier"]' } },
      },
    }),
  );
  assert.equal(result["harness-problems-json"], '["agent"]');
  assert.equal(result["verify-harness-problems-json"], '["verifier"]');
});
