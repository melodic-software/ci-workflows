import assert from "node:assert/strict";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { changeFixtureRepo, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const RULE_FILE = "components/ast-grep/rules/calls.yaml";
const RULES = `id: avoid-debug
language: JavaScript
severity: error
message: Remove debug calls
rule: { pattern: debug() }
metadata: { gate: report }
---
id: avoid-trace
language: JavaScript
severity: warning
message: Remove trace calls
rule: { pattern: trace() }
metadata:
  gate: new-only
`;

function check({
  file = "app.js",
  before = "",
  after,
  rules = RULES,
  mode = "enforcing",
  baseRef = "main",
}) {
  const standardsDir = makeTemporaryDirectory("sa-ast-grep-");
  writeStandards(standardsDir, {
    "components/ast-grep/sgconfig.yaml": "ruleDirs: [rules]\n",
    [RULE_FILE]: rules,
  });
  const { dir, gitEnv } = changeFixtureRepo({
    base: {
      [file]: before,
      ".github/static-analysis-ratchets.json": '{"tools":{"ast-grep":{"maxFindings":0}}}',
    },
    edit: { [file]: after },
  });
  return runStaticAnalysisCheck({
    tool: "ast-grep",
    rootDir: dir,
    env: gitEnv,
    standardsDir,
    baseRef,
    mode,
  });
}

test("report shows an existing finding as a warning in enforcing mode", () => {
  const result = check({ before: "debug();\n", after: "\ndebug();\n" });
  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.deepEqual(
    result.advisoryFindings.map(({ code, severity, line }) => [code, severity, line]),
    [["avoid-debug", "warning", 2]],
  );
});

test("new-only passes an existing finding in a changed file in enforcing mode", () => {
  const result = check({ before: "trace();\n", after: "\ntrace();\n" });
  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.equal(result.advisoryFindings[0].code, "avoid-trace");
});

for (const mode of ["auto", "enforcing"]) {
  test(`${mode} passes a new report finding and an old new-only finding with a zero ceiling`, () => {
    const result = check({ before: "trace();\n", after: "debug();\ntrace();\n", mode });
    assert.equal(result.ok, true, result.remedy.join("\n"));
    assert.equal(result.advisoryFindings.length, 2);
    assert.equal(result.report.metrics.advisoryFindings, 2);
  });

  test(`${mode} blocks only the new-only rule when both counts rise in one file`, () => {
    const result = check({ after: "debug();\ntrace();\n", mode });
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.blockingFindings.map(({ code }) => code),
      ["avoid-trace"],
    );
    assert.deepEqual(
      result.advisoryFindings.map(({ code }) => code),
      ["avoid-debug"],
    );
    assert.ok(result.remedy.includes("  app.js [avoid-trace]: 0 before, 1 now"));
    assert.doesNotMatch(result.remedy.join("\n"), /avoid-debug|enforcing mode|ceiling/u);
  });
}

test("report overrides the positive-condition-first fallback even on a new finding", () => {
  const result = check({
    after: "debug();\n",
    rules: RULES.replace("avoid-debug", "positive-condition-first-js"),
  });
  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.equal(result.advisoryFindings[0].code, "positive-condition-first-js");
});

test("a Lua rule judges a changed Lua file", () => {
  const result = check({
    file: "app.lua",
    after: "trace()\n",
    rules: RULES.replaceAll("JavaScript", "Lua"),
  });
  assert.deepEqual(
    result.blockingFindings.map(({ code, file }) => [code, file]),
    [["avoid-trace", "app.lua"]],
  );
});

test("a rule without a gate keeps the tool's mode alongside a report rule", () => {
  const result = check({
    before: "trace();\n",
    after: "debug();\ntrace();\n",
    rules: RULES.replace("  gate: new-only", "  author: standards\n..."),
  });
  assert.deepEqual(
    result.blockingFindings.map(({ code }) => code),
    ["avoid-trace"],
  );
  assert.equal(result.advisoryFindings[0].code, "avoid-debug");
});

test("new-only passes without a base branch", () => {
  const result = check({ after: "trace();\n", baseRef: "" });
  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.equal(result.advisoryFindings[0].code, "avoid-trace");
});

test("advisory mode warns even when a new-only count rises", () => {
  const result = check({ after: "trace();\n", mode: "advisory" });
  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.equal(result.advisoryFindings[0].code, "avoid-trace");
});

for (const [rules, line] of [
  ["id: first\n\tgate: report\n", 2],
  ["id: first\r\n...\r\n--- # second\r\nid: second\r\nmetadata:\r\n\tgate: report\r\n", 6],
]) {
  test(`invalid rule YAML names the file and line ${line} in the file`, () => {
    assert.throws(() => check({ after: "ok();\n", rules }), {
      message: `${RULE_FILE}: line ${line}: tab indentation`,
    });
  });
}

test("an invalid gate names the rule file and allowed values even without a match", () => {
  assert.throws(
    () => check({ after: "ok();\n", rules: RULES.replace("new-only", "sometimes") }),
    ({ message }) =>
      message.includes(RULE_FILE) &&
      message.includes("sometimes") &&
      message.includes("report") &&
      message.includes("new-only"),
  );
});
