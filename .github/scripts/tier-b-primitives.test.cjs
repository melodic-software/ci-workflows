"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

const TIER_B_ACTIONS = [
  {
    dir: ".github/actions/resolve-diff-base",
    expectedName: "Resolve Diff Base",
  },
  {
    dir: ".github/actions/clean-merge-group-zombies",
    expectedName: "Clean Merge Group Zombies",
  },
  {
    dir: ".github/actions/pr-require-checks/require-review-verdict",
    expectedName: "Require Review Verdict",
  },
  {
    dir: ".github/actions/pr-require-checks/check-queue-holds",
    expectedName: "Check Queue Holds",
  },
  {
    dir: ".github/actions/pr-require-checks/report-ci-status",
    expectedName: "Report CI Status",
  },
  {
    dir: ".github/actions/request-lane-token",
    expectedName: "Request Lane Token",
  },
];

test("every Tier B primitive action satisfies input cap (<=7), exact Title Case name, and zero consumer hardcoding", () => {
  for (const { dir, expectedName } of TIER_B_ACTIONS) {
    const actionFile = path.join(REPO_ROOT, dir, "action.yml");
    const doc = parseWorkflow(fs.readFileSync(actionFile, "utf8"));
    assert.equal(doc.name, expectedName, `${dir}: unexpected action name`);
    const inputs = Object.keys(doc.inputs ?? {});
    assert.ok(
      inputs.length <= 7,
      `${dir}: expected <= 7 inputs, found ${inputs.length} (${inputs.join(", ")})`,
    );

    for (const entry of fs.readdirSync(path.join(REPO_ROOT, dir))) {
      if (entry.includes(".test.")) continue;
      const full = path.join(REPO_ROOT, dir, entry);
      if (!fs.statSync(full).isFile()) continue;
      const text = fs.readFileSync(full, "utf8");
      assert.equal(
        text.includes("melodic-software"),
        false,
        `${dir}/${entry} must not hardcode consumer org literal`,
      );
      assert.equal(
        text.includes("claude-code-plugins"),
        false,
        `${dir}/${entry} must not hardcode consumer repo literal`,
      );
    }
  }
});
