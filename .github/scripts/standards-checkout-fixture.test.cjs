"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

test("local standards checkouts have distinct folders that disappear on exit", () => {
  const root = makeTemporaryDirectory("standards-test-");
  const script = `
    require("node:child_process").execFileSync = (command, args, { env }) =>
      command === "bash" ? env.RUNNER_TEMP : "";
    const { STANDARDS_ROOT } = require("./standards-checkout-fixture.cjs");
    require("node:assert/strict").ok(require("node:fs").existsSync(STANDARDS_ROOT));
    console.log(STANDARDS_ROOT);
  `;
  const checkout = () =>
    execFileSync(process.execPath, ["-e", script], {
      cwd: __dirname,
      env: { PATH: "", TMPDIR: root },
      encoding: "utf8",
    }).trim();
  const first = checkout();
  const second = checkout();
  assert.notEqual(first, second);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.existsSync(second), false);
});
