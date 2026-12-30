"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { run } = require("./collect.cjs");

const PROBLEM = { fingerprint: "0123456789abcdef", stage: "code-review", subject: "GUIDE.md" };

test("lists a fingerprint of several stages once and ignores a malformed one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-problem-reports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const other = { ...PROBLEM, fingerprint: "fedcba9876543210" };
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify([PROBLEM]));
  fs.writeFileSync(
    path.join(dir, "b.json"),
    JSON.stringify([{ ...PROBLEM, stage: "security-review" }, other, { fingerprint: "../x" }]),
  );
  const outputs = {};
  const core = { setOutput: (name, value) => Object.assign(outputs, { [name]: value }) };
  run({ core, env: { REPORTS_DIR: dir } });
  assert.deepEqual(JSON.parse(outputs.problems), [PROBLEM, other]);
});
