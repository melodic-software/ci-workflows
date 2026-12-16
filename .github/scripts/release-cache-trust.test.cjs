"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const CACHE_USES = /^actions\/cache(?:\/(restore|save))?@/u;

function cacheSteps() {
  const found = [];
  for (const dir of fs.readdirSync(ACTIONS_DIR)) {
    const file = path.join(ACTIONS_DIR, dir, "action.yml");
    if (!fs.existsSync(file)) {
      continue;
    }
    const action = parseWorkflow(fs.readFileSync(file, "utf8"));
    for (const step of action.runs?.steps ?? []) {
      const match = CACHE_USES.exec(String(step.uses ?? ""));
      if (match) {
        found.push({ dir, step, kind: match[1] ?? "restore" });
      }
    }
  }
  return found;
}

function runs({ step, kind }, event, ref) {
  const expression = String(step.if ?? "true")
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(
      "format('refs/heads/{0}', github.event.repository.default_branch)",
      JSON.stringify("refs/heads/main"),
    )
    .replace(
      "startsWith(github.event_name, 'pull_request')",
      String(event.startsWith("pull_request")),
    )
    .replace(/inputs\.mode/gu, JSON.stringify(kind))
    .replace(/inputs\.cache-hit/gu, JSON.stringify("false"))
    .replace(/steps\.[\w-]+\.outputs\.[\w-]+/gu, JSON.stringify("false"))
    .replace(/github\.event_name/gu, JSON.stringify(event))
    .replace(/github\.ref\b/gu, JSON.stringify(ref))
    .replaceAll("==", "===")
    .replaceAll("!===", "!==")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z0-9/_=!&|()-]+$/u, expression);
  return Function(`return Boolean(${expression});`)();
}

const steps = cacheSteps();

test("the release caches are found", () => {
  assert.ok(steps.length >= 19, String(steps.length));
});

test("every release cache restores and saves only on the default branch or a schedule", () => {
  for (const entry of steps) {
    const label = `${entry.dir}: ${entry.step.name}`;
    assert.equal(runs(entry, "push", "refs/heads/main"), true, label);
    assert.equal(runs(entry, "schedule", "refs/heads/main"), true, label);
    assert.equal(
      runs(entry, "workflow_dispatch", "refs/heads/main"),
      true,
      label,
    );
    assert.equal(
      runs(entry, "pull_request", "refs/pull/7/merge"),
      false,
      label,
    );
    assert.equal(
      runs(entry, "pull_request_target", "refs/heads/main"),
      false,
      label,
    );
    assert.equal(
      runs(entry, "pull_request_review", "refs/heads/main"),
      false,
      label,
    );
    assert.equal(
      runs(entry, "merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"),
      false,
      label,
    );
    assert.equal(runs(entry, "push", "refs/heads/feature"), false, label);
    assert.equal(
      runs(entry, "workflow_dispatch", "refs/heads/feature"),
      false,
      label,
    );
  }
});
