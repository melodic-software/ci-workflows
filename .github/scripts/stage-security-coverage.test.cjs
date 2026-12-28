"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

test("the security plan reaches the coverage step before context upload", () => {
  const readYaml = (file) =>
    parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
  const { jobs } = readYaml("workflows/_resolve-pr-context.yml");
  const { steps, outputs } = jobs["resolve-pr-context"];
  const publish = steps.find(({ uses }) => uses === "$/.github/actions/publish-pr-context");
  const stepsContext = {
    steps: {
      opts: { outputs: { stage: "all" } },
      "stage-configs": { outputs: { "sec-stage-enabled": "enabled" } },
      risk: { outputs: { "security-review-skip": "skip" } },
      incremental: { outputs: { "security-carried-forward": "carried" } },
      cred: { outputs: { "sec-claude-disabled": "disabled" } },
    },
  };
  const plan = evaluate(publish.with["security-plan-json"], stepsContext);
  const staging = readYaml("actions/publish-pr-context/action.yml").runs.steps;
  const coverage = staging.find(
    (step) => step.with?.script === "stage-workflow-payload:security-coverage",
  );
  const upload = staging.findIndex((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(coverage && staging.indexOf(coverage) < upload);
  const context = { inputs: { "security-plan-json": plan, "all-ai-disabled": "false" } };
  assert.equal(evaluate(coverage.if, context), true);
  const parsedPlan = JSON.parse(evaluate(coverage.env.SECURITY_PLAN_JSON, context));
  assert.deepEqual(parsedPlan, {
    STAGE: "all",
    SEC_EN: "enabled",
    SEC_SKIP: "skip",
    SEC_CARRIED_FORWARD: "carried",
    SEC_DISABLED: "disabled",
  });
  const planStep = steps.find(({ id }) => id === "plan");
  for (const key of ["STAGE", "SEC_EN", "SEC_SKIP", "SEC_CARRIED_FORWARD"]) {
    assert.equal(evaluate(planStep.env[key], stepsContext), parsedPlan[key], key);
  }
  assert.equal(evaluate(outputs["sec-claude-disabled"], stepsContext), parsedPlan.SEC_DISABLED);
});

test("security-coverage tells code-review whether security-review runs", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const base = { STAGE: "all", SEC_EN: "true", SEC_SKIP: "false" };
  const cases = [
    ["runs", {}, true],
    ["skipped as docs-only", { SEC_SKIP: "true" }, false],
    ["disabled in automation.json", { SEC_EN: "false" }, false],
    ["disabled by a switch", { SEC_DISABLED: "true" }, false],
    ["not selected", { STAGE: "code-review" }, false],
    ["earlier pass carried forward", { SEC_CARRIED_FORWARD: "true" }, false],
  ];
  for (const [name, plan, expected] of cases) {
    const root = makeTemporaryDirectory("security-coverage-");
    const contextDir = path.join(root, "pr-context");
    const partitionsDir = path.join(root, "pr-partitions");
    const manifests = [
      path.join(contextDir, "manifest.json"),
      path.join(partitionsDir, "01", "manifest.json"),
      path.join(partitionsDir, "02", "manifest.json"),
    ];
    for (const file of manifests) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"partition_id":"p"}', "utf8");
    }
    stageWorkflowPayload("security-coverage", {
      SECURITY_PLAN_JSON: JSON.stringify({ ...base, ...plan }),
      CONTEXT_DIR: contextDir,
      PARTITIONS_OUT_DIR: partitionsDir,
      GITHUB_OUTPUT: path.join(root, "output"),
    });
    for (const file of manifests) {
      assert.deepEqual(
        JSON.parse(fs.readFileSync(file, "utf8")),
        { partition_id: "p", security_reviewed_separately: expected },
        name,
      );
    }
  }
});

test("one rule decides everywhere whether security-review runs", async () => {
  const { computeBaseReviewFlags, runsSecurityReview } = await import(
    "./stage-security-coverage.mjs"
  );
  const runs = { selected: true, enabled: true };
  assert.equal(runsSecurityReview(runs), true);
  for (const change of [
    { selected: false },
    { enabled: false },
    { skipped: true },
    { carriedForward: true },
    { isAutoTier: true },
    { claudeDisabled: true },
  ]) {
    assert.equal(runsSecurityReview({ ...runs, ...change }), false, JSON.stringify(change));
  }
  const skipped = { SEC_EN: "true", SEC_SKIP: "true", SEC_SKIP_REASON: "docs-only-low-risk" };
  const reasonOf = (env, isAutoTier = false) =>
    computeBaseReviewFlags({ ...skipped, ...env }, isAutoTier).secSkipReason;
  assert.equal(reasonOf({}), "docs-only-low-risk");
  assert.equal(reasonOf({ SEC_EN: "false" }), "");
  assert.equal(reasonOf({ SEC_CARRIED_FORWARD: "true" }), "");
  assert.equal(reasonOf({}, true), "");
});
