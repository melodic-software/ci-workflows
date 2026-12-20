"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const action = parseWorkflow(
  fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "actions",
      "setup-check-tool-cache",
      "action.yml",
    ),
    "utf8",
  ),
);

function runs(stepName, context) {
  const step = action.runs.steps.find((s) => s.name === stepName);
  const expression = String(step.if)
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(
      "format('refs/heads/{0}', github.event.repository.default_branch)",
      JSON.stringify(`refs/heads/${context.defaultBranch}`),
    )
    .replace(/inputs\.mode/gu, JSON.stringify(context.mode))
    .replace(/inputs\.cache-hit/gu, JSON.stringify(context.cacheHit ?? "false"))
    .replace(
      "contains(',pull_request,merge_group,schedule,', format(',{0},', github.event_name))",
      String(
        ["pull_request", "merge_group", "schedule"].includes(context.event),
      ),
    )
    .replace(
      "startsWith(github.event_name, 'pull_request')",
      String(context.event.startsWith("pull_request")),
    )
    .replace(/github\.event_name/gu, JSON.stringify(context.event))
    .replace(/github\.ref\b/gu, JSON.stringify(context.ref))
    .replaceAll("==", "===")
    .replaceAll("!===", "!==")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z0-9/_=!&|()-]+$/u, expression);
  return Function(`return Boolean(${expression});`)();
}

const RESTORE = "Restore shared check tool cache";
const SAVE = "Save shared check tool cache";
const restore = (event, ref, defaultBranch = "main") =>
  runs(RESTORE, { mode: "restore", event, ref, defaultBranch });
const save = (event, ref, defaultBranch = "main") =>
  runs(SAVE, { mode: "save", event, ref, defaultBranch });

test("the shared tool cache is restored on pull_request, merge_group, default branch, or schedule", () => {
  assert.equal(restore("push", "refs/heads/main"), true);
  assert.equal(restore("schedule", "refs/heads/main"), true);
  assert.equal(restore("schedule", "refs/heads/main", ""), true);
  assert.equal(restore("workflow_dispatch", "refs/heads/main"), true);
  assert.equal(restore("pull_request", "refs/pull/7/merge"), true);
  assert.equal(restore("pull_request_target", "refs/heads/main"), false);
  assert.equal(restore("pull_request_review", "refs/heads/main"), false);
  assert.equal(
    restore("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"),
    true,
  );
  assert.equal(restore("push", "refs/heads/feature"), false);
  assert.equal(restore("workflow_dispatch", "refs/heads/feature"), false);
});

test("the shared tool cache caches only verified release archives, never ci-workflows/bin", () => {
  for (const stepName of [RESTORE, SAVE]) {
    const step = action.runs.steps.find((s) => s.name === stepName);
    assert.equal(
      step.with.path,
      `\${{ runner.temp }}/ci-workflows-release-cache`,
      `${stepName} must cache only ci-workflows-release-cache`,
    );
    assert.doesNotMatch(
      String(step.with.path),
      /ci-workflows\/bin/u,
      `${stepName} must never cache ci-workflows/bin`,
    );
  }
});

test("the shared tool cache is saved only on the default branch or a schedule", () => {
  assert.equal(save("push", "refs/heads/main"), true);
  assert.equal(save("schedule", "refs/heads/main"), true);
  assert.equal(save("schedule", "refs/heads/main", ""), true);
  assert.equal(save("pull_request", "refs/pull/7/merge"), false);
  assert.equal(save("pull_request_target", "refs/heads/main"), false);
  assert.equal(save("push", "refs/heads/feature"), false);
  assert.equal(save("workflow_dispatch", "refs/heads/main"), true);
  assert.equal(save("pull_request_review", "refs/heads/main"), false);
  assert.equal(
    save("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"),
    false,
  );
  assert.equal(save("workflow_dispatch", "refs/heads/feature"), false);
});

test("an exact cache hit is not saved again", () => {
  assert.equal(
    runs(SAVE, {
      mode: "save",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
      cacheHit: "true",
    }),
    false,
  );
});

test("save mode never restores", () => {
  assert.equal(
    runs(RESTORE, {
      mode: "save",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
    }),
    false,
  );
});

test("restore mode never saves", () => {
  assert.equal(
    runs(SAVE, {
      mode: "restore",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
    }),
    false,
  );
});
