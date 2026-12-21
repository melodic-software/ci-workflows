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
  for (const entry of fs.readdirSync(ACTIONS_DIR, { recursive: true })) {
    if (
      path.basename(entry) !== "action.yml" ||
      entry.split(path.sep).includes("node_modules")
    ) {
      continue;
    }
    const dir = path.dirname(entry);
    const file = path.join(ACTIONS_DIR, entry);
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

function runs(
  { step, kind },
  event,
  ref,
  defaultBranch = "main",
  output = "false",
) {
  const expression = String(step.if ?? "true")
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(
      "format('refs/heads/{0}', github.event.repository.default_branch)",
      JSON.stringify(`refs/heads/${defaultBranch}`),
    )
    .replace(
      "startsWith(github.event_name, 'pull_request')",
      String(event.startsWith("pull_request")),
    )
    .replace(
      /contains\('([^']+)',\s*format\(',\{0\},',\s*github\.event_name\)\)/gu,
      (_match, list) => String(list.includes(`,${event},`)),
    )
    .replace(/inputs\.mode/gu, JSON.stringify(kind))
    .replace(/inputs\.cache-hit/gu, JSON.stringify(output))
    .replace(/steps\.[\w-]+\.outputs\.[\w-]+/gu, JSON.stringify(output))
    .replace(/github\.event_name/gu, JSON.stringify(event))
    .replace(/github\.ref\b/gu, JSON.stringify(ref))
    .replace(/([!=])=/gu, "$1==")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z0-9/_=!&|()-]+$/u, expression);
  return Function(`return Boolean(${expression});`)();
}

const steps = cacheSteps();

test("the release caches are found", () => {
  const found = steps.map(({ dir, kind }) => `${dir}:${kind}`).sort();
  const expected = [
    "actionlint:restore",
    "actionlint:restore",
    "actionlint:save",
    "actionlint:save",
    "setup-ci-toolchains:restore",
    "setup-ci-toolchains:restore",
    "setup-ci-toolchains:restore",
    "setup-ci-toolchains:save",
    "setup-ci-toolchains:save",
    "setup-ci-toolchains:save",
    ...[
      "check-yaml-format",
      "editorconfig-checker",
      "gitleaks",
      "install-lychee",
      "setup-check-tool-cache",
      "shellcheck",
      "shfmt",
      "typos",
      "zizmor",
    ].flatMap((dir) => [`${dir}:restore`, `${dir}:save`]),
  ].sort();
  assert.deepEqual(found, expected);
});

test("every release cache runs on the default branch or a schedule after a miss", () => {
  for (const entry of steps) {
    const label = `${entry.dir}: ${entry.step.name}`;
    for (const output of ["", "false"]) {
      assert.equal(
        runs(entry, "push", "refs/heads/main", "main", output),
        true,
        label,
      );
      assert.equal(
        runs(entry, "schedule", "refs/heads/main", "main", output),
        true,
        label,
      );
      assert.equal(
        runs(entry, "schedule", "refs/heads/main", "", output),
        true,
        label,
      );
      assert.equal(
        runs(entry, "workflow_dispatch", "refs/heads/main", "main", output),
        true,
        label,
      );
    }
  }
});

test("release cache save never runs for a pull request or another ref, while read-only restore runs on PRs and merge_group", () => {
  const restoreAllowedOnPr = new Set(["pull_request", "merge_group"]);
  const cases = [
    ["pull_request", "refs/pull/7/merge"],
    ["pull_request_target", "refs/heads/main"],
    ["pull_request_review", "refs/heads/main"],
    ["merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"],
    ["push", "refs/heads/feature"],
    ["push", "refs/tags/v1"],
    ["workflow_dispatch", "refs/heads/feature"],
  ];
  for (const entry of steps) {
    const label = `${entry.dir}: ${entry.step.name}`;
    const hasPriorHitGuard = /steps\.[\w-]+\.outputs\.[\w-]+/u.test(
      String(entry.step.if ?? ""),
    );
    for (const [event, ref] of cases) {
      for (const output of ["", "false", "true"]) {
        const expected =
          entry.kind === "restore" &&
          restoreAllowedOnPr.has(event) &&
          !(hasPriorHitGuard && output === "true");
        assert.equal(
          runs(entry, event, ref, "main", output),
          expected,
          `${label} ${event} ${ref} output=${output}`,
        );
      }
    }
  }
});
