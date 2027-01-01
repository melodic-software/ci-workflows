"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");

const helper = path.join(__dirname, "test-abilities.cjs");

function runTestThatNeeds(isPresent, variables) {
  const script = `
    const assert = require("node:assert/strict");
    const { test } = require("node:test");
    const { needsAbility } = require(${JSON.stringify(helper)});
    test("planted", needsAbility("fly", ${isPresent}), () => {
      assert.ok(${isPresent}, "cannot fly");
    });
  `;
  const { CI: _ci, GITHUB_RUN_ID: _run, NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const { status, stdout } = spawnSync(process.execPath, ["--test-reporter=tap", "-e", script], {
    encoding: "utf8",
    env: { ...env, ...variables },
  });
  return { status, stdout };
}

const checkRun = { CI: "true", GITHUB_RUN_ID: "1" };

for (const [place, variables] of [
  ["on a computer", {}],
  ["in the shell of a cloud agent", { CI: "true", GITHUB_ACTIONS: "true" }],
]) {
  test(`a missing ability skips the test ${place} and is named in the reason`, () => {
    const { status, stdout } = runTestThatNeeds(false, variables);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^ok 1 - planted # SKIP this computer cannot fly$/mu);
  });
}

test("a missing ability fails the test in a check run", () => {
  const { status, stdout } = runTestThatNeeds(false, checkRun);
  assert.equal(status, 1, stdout);
  assert.match(stdout, /^not ok 1 - planted$/mu);
});

test("a present ability runs the test", () => {
  for (const variables of [{}, checkRun]) {
    const { status, stdout } = runTestThatNeeds(true, variables);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^ok 1 - planted$/mu);
  }
});
