"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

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
