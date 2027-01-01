"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { run } = require("./collect.cjs");

const PROBLEM = { fingerprint: "0123456789abcdef", stage: "code-review", subject: "GUIDE.md" };

function collect(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-problem-reports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, reports] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(reports));
  }
  const outputs = {};
  const logged = [];
  const core = {
    setOutput: (name, value) => Object.assign(outputs, { [name]: value }),
    info: (text) => logged.push(text),
  };
  run({ core, env: { REPORTS_DIR: dir } });
  return { problems: JSON.parse(outputs.problems), logged };
}

test("lists a fingerprint of several stages once and ignores a malformed one", (t) => {
  const other = { ...PROBLEM, fingerprint: "fedcba9876543210" };
  const { problems, logged } = collect(t, {
    "a.json": [PROBLEM],
    "b.json": [{ ...PROBLEM, stage: "security-review" }, other, { fingerprint: "../x" }],
  });
  assert.deepEqual(problems, [PROBLEM, other]);
  assert.deepEqual(logged, []);
});

test("a run without a report has no problem to list", () => {
  const outputs = {};
  const core = { setOutput: (name, value) => Object.assign(outputs, { [name]: value }) };
  const missing = path.join(os.tmpdir(), "harness-problem-reports-missing");
  run({ core, env: { REPORTS_DIR: missing } });
  assert.deepEqual(outputs, { problems: "" });
});

test("a stage with many problems leaves room for the other stages and says what it dropped", (t) => {
  const reportsOf = (stage, count) =>
    Array.from({ length: count }, (_, index) => ({
      fingerprint: `${stage}${index}`.padStart(16, "0"),
      stage,
    }));
  const { problems, logged } = collect(t, {
    "a.json": reportsOf("a", 7),
    "b.json": reportsOf("b", 2),
  });
  assert.deepEqual(
    problems.map(({ stage }) => stage),
    ["a", "b", "a", "b", "a"],
  );
  assert.match(logged.join(), /5 of 9/u);
});
