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

test("the merge queue checks compare with the target branch of the event", () => {
  const readAction = (name) =>
    parseWorkflow(
      fs.readFileSync(
        path.join(REPO_ROOT, ".github/actions", name, "action.yml"),
        "utf8",
      ),
    );
  const expression = (text) => `\${{ ${text} }}`;
  const targetBranch = "github.event.merge_group.base_ref";
  const entryAhead = "github.event.merge_group.base_sha";

  const { inputs, runs } = readAction("resolve-diff-base");
  const resolve = runs.steps.find(({ id }) => id === "resolve");
  assert.equal(
    inputs["base-ref"].default,
    expression(`github.base_ref || ${targetBranch}`),
  );
  assert.equal(inputs["merge-group-base-sha"].default, expression(entryAhead));
  assert.equal(resolve.env.BASE_REF, expression("inputs.base-ref"));
  assert.equal(
    resolve.env.MERGE_GROUP_BASE_SHA,
    expression("inputs.merge-group-base-sha"),
  );

  const scan = readAction("gitleaks").runs.steps.find(({ run }) =>
    run?.includes("scan.sh"),
  );
  assert.equal(scan.env.EVENT_NAME, expression("github.event_name"));
  assert.equal(scan.env.BASE_REF, expression(targetBranch));
  assert.equal(
    scan.env.BASE_SHA,
    expression(`github.event.pull_request.base.sha || ${entryAhead}`),
  );
});
