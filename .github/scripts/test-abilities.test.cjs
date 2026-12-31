"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");

const helper = path.join(__dirname, "test-abilities.cjs");

function runTestThatNeeds(isPresent, CI) {
  const script = `
    const assert = require("node:assert/strict");
    const { test } = require("node:test");
    const { needsAbility } = require(${JSON.stringify(helper)});
    test("planted", needsAbility("fly", ${isPresent}), () => {
      assert.ok(${isPresent}, "cannot fly");
    });
  `;
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const { status, stdout } = spawnSync(process.execPath, ["--test-reporter=tap", "-e", script], {
    encoding: "utf8",
    env: { ...env, CI },
  });
  return { status, stdout };
}

test("a missing ability skips the test and is named in the reason", () => {
  const { status, stdout } = runTestThatNeeds(false, "");
  assert.equal(status, 0, stdout);
  assert.match(stdout, /^ok 1 - planted # SKIP this computer cannot fly$/mu);
});

test("a missing ability fails the test in CI", () => {
  const { status, stdout } = runTestThatNeeds(false, "true");
  assert.equal(status, 1, stdout);
  assert.match(stdout, /^not ok 1 - planted$/mu);
});

test("a present ability runs the test", () => {
  for (const CI of ["", "true"]) {
    const { status, stdout } = runTestThatNeeds(true, CI);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^ok 1 - planted$/mu);
  }
});
