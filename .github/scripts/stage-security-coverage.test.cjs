"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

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

test("code-review is told before upload whether security-review runs, from the values that decide it", () => {
  const readYaml = (file) =>
    parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
  const { outputs, steps } = readYaml("workflows/_resolve-pr-context.yml").jobs[
    "resolve-pr-context"
  ];
  assert.doesNotMatch(steps.find((s) => s.id === "incremental").if, /incremental-config/u);
  const plan = steps.find((s) => s.id === "plan").env;
  const decided = [
    plan.STAGE,
    plan.SEC_EN,
    plan.SEC_SKIP,
    plan.SEC_CARRIED_FORWARD,
    outputs["sec-claude-disabled"].replace(" || 'false'", ""),
  ].map((value) => value.replace(/^\$\{\{ (.*) \}\}$/u, "toJSON($1)"));
  assert.equal(
    steps.find((s) => s.id === "dependabot").with["security-plan-json"],
    `\${{ format('{{"STAGE":{0},"SEC_EN":{1},"SEC_SKIP":{2},"SEC_CARRIED_FORWARD":{3},"SEC_DISABLED":{4}}}', ${decided.join(", ")}) }}`,
  );

  const publish = readYaml("actions/publish-pr-context/action.yml").runs.steps;
  const at = publish.findIndex(
    (s) => s.with?.script === "stage-workflow-payload:security-coverage",
  );
  assert.match(
    fs.readFileSync(
      path.join(__dirname, "../actions/run-automation-script/dispatch-bash.sh"),
      "utf8",
    ),
    /^ +stage-workflow-payload:security-coverage \| \\$/mu,
    "the script must be on the dispatcher's allowlist",
  );
  assert.equal(publish[at].env.SECURITY_PLAN_JSON, `\${{ inputs.security-plan-json }}`);
  assert.ok(at < publish.findIndex((s) => s.name === "Upload PR context artifact"));
  assert.match(
    readYaml("workflows/review-pull-request.yml").jobs["review-security"].if,
    /outputs\.run-security-review == 'true' && [\w.-]+\.outputs\.sec-claude-disabled != 'true'/u,
  );

  const capability = path.join(
    __dirname,
    "../../packages/automation-core/src/capabilities/pull-request-review",
  );
  assert.match(
    fs.readFileSync(path.join(capability, "code-review.md"), "utf8"),
    /`security_reviewed_separately: false`: then also report security defects/u,
  );
  const schema = JSON.parse(
    fs.readFileSync(path.join(capability, "code-review.schema.json"), "utf8"),
  );
  assert.ok(schema.properties.findings.items.properties.category.enum.includes("security"));
});
