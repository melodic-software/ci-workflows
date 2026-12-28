"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "../..");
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
      ["", "0", "0"],
      ["", "", ""],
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
  assert.equal(
    evaluate(outputs["harness-problems"].value, {
      jobs: {
        "run-primary": { outputs: primary },
        "run-fallback": { outputs: { outcome: "failure", "harness-problems": "" } },
      },
    }),
    "",
  );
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
        "push-unblock": { outputs: { "resolved-thread-count": "" } },
      },
    }),
  );
  assert.equal(result["harness-problems-json"], '["agent"]');
  assert.equal(result["verify-harness-problems-json"], '["verifier"]');
  assert.equal(result["resolved-thread-count"], "");
});

test("mutation generation requires a reported, nonzero eligible file count", () => {
  const { jobs } = workflow("run-mutation-tests.yml");
  const plan = jobs["resolve-mutation-plan"];
  const generate = jobs["generate-mutants"].if;
  for (const count of ["", "0", "1"]) {
    const steps = { scope: { outputs: { "eligible-file-count": count } } };
    const reported = evaluate(plan.outputs["eligible-file-count"], { steps });
    assert.equal(reported, count);
    const outputs = { enabled: "true", "eligible-file-count": reported };
    assert.equal(
      evaluate(generate, { needs: { "resolve-mutation-plan": { outputs } } }),
      count === "1",
    );
  }
});
