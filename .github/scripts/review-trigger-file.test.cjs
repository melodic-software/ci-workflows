"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { findForbiddenSteps } = require("../actions/zizmor/check-review-trigger.cjs");

const ROOT = path.resolve(__dirname, "../..");
const CHECK = path.join(ROOT, ".github/actions/zizmor/check-review-trigger.cjs");
const REVIEW_WORKFLOW = ".github/workflows/on-pull-request-review.yml";

const workflow = (on, step) => `on:
${on}
jobs:
  resolve:
    runs-on: ubuntu-slim
    steps:
      - uses: melodic-software/ci-workflows/.github/actions/resolve-pr-review-trigger@main
      - ${step}
  review:
    uses: melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main
`;
const TARGET = "  pull_request_target:\n    types: [opened]";
const CLEAN = "uses: acme/no-code@main";

test("a review workflow with pull_request_target may have no checkout and no run step", () => {
  assert.deepEqual(findForbiddenSteps(workflow(TARGET, CLEAN)), []);
  assert.deepEqual(findForbiddenSteps(workflow(TARGET, "run: 'true'")), [
    "job resolve, step 2: a `run:` step",
  ]);
  for (const uses of ["actions/checkout@v7", "acme/git-Checkout-lite@main"]) {
    assert.deepEqual(findForbiddenSteps(workflow(TARGET, `uses: ${uses}`)), [
      "job resolve, step 2: a checkout",
    ]);
  }
});

test("a step in a parallel group is limited too, and counts in the step number", () => {
  const grouped = (...steps) =>
    workflow(
      TARGET,
      `parallel:\n${steps.map((step) => `          - ${step}\n`).join("")}      - run: 'true'`,
    );
  assert.deepEqual(findForbiddenSteps(grouped(CLEAN, "run: 'true'", "uses: actions/checkout@v7")), [
    "job resolve, step 3: a `run:` step",
    "job resolve, step 4: a checkout",
    "job resolve, step 5: a `run:` step",
  ]);
});

test("each way to write the trigger counts, and pull_request alone is not limited", () => {
  for (const [on, count] of [
    ["  pull_request_target:", 1],
    ["  pull_request:", 0],
  ]) {
    assert.equal(findForbiddenSteps(workflow(on, "run: 'true'")).length, count, on);
  }
  for (const on of ["pull_request_target", "[pull_request, pull_request_target]"]) {
    const text = workflow("", "run: 'true'").replace("on:\n", `on: ${on}`);
    assert.equal(findForbiddenSteps(text).length, 1, on);
  }
});

test("the check fails the step, and this repository's own file passes", () => {
  const directory = makeTemporaryDirectory("review-trigger-");
  const run = (cwd) => spawnSync(process.execPath, [CHECK], { cwd, encoding: "utf8" });
  assert.equal(run(directory).status, 0);
  const file = path.join(directory, REVIEW_WORKFLOW);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const text of [workflow(TARGET, "run: 'true'"), "on: [push\n"]) {
    fs.writeFileSync(file, text);
    const result = run(directory);
    assert.equal(result.status, 1, text);
    assert.match(result.stdout, /^::error file=/u);
  }
  fs.writeFileSync(file, `---\n${workflow(TARGET, CLEAN)}`);
  assert.equal(run(directory).status, 0);
  const forged = String.raw`"x\n::stop-commands::y"`;
  fs.writeFileSync(file, workflow(TARGET, "run: 'true'").replace("resolve:", `${forged}:`));
  assert.match(run(directory).stdout, /^::error [^\n]*x%0A::stop-commands::y[^\n]*\n$/u);
  assert.equal(run(ROOT).status, 0);
});
