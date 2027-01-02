import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { changeFixtureRepo, writePinnedTool, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const BYTE_ORDER_MARK = "\uFEFF";

const STOPS_AT_WHAT_IT_CANNOT_READ = `#!${process.execPath}
const { existsSync, readFileSync } = require("node:fs");
const files = process.argv.slice(process.argv.indexOf("--") + 1);
const readsDollar = existsSync(".sqruff");
const findingsIn = (text) => {
  if (text.startsWith("\\uFEFF") || (text.includes("$") && !readsDollar))
    return [{ range: { start: { line: 1 } }, message: "Unable to lex characters", code: "LXR" }];
  if (text.includes("(") && !text.includes(")"))
    return [{ range: { start: { line: 1 } }, message: "Couldn't find closing bracket", code: null }];
  return [];
};
const report = Object.fromEntries(files.map((file) => [file, findingsIn(readFileSync(file, "utf8"))]));
console.log(JSON.stringify(report));
process.exitCode = Object.values(report).some((found) => found.length > 0) ? 1 : 0;
`;

function checkChange(mode, scenario) {
  const { dir, gitEnv, git } = changeFixtureRepo(scenario);
  git("add", "-A");
  const bin = makeTemporaryDirectory("sa-sqruff-bin-");
  writePinnedTool(bin, "sqruff", STOPS_AT_WHAT_IT_CANNOT_READ);
  const standardsDir = makeTemporaryDirectory("sa-sqruff-std-");
  writeStandards(standardsDir, { "components/lefthook/sqruff.cfg": "[sqruff]\n" });
  return runStaticAnalysisCheck({
    tool: "sqruff",
    rootDir: dir,
    baseRef: "main",
    mode,
    standardsDir,
    env: { ...gitEnv, PATH: `${bin}${path.delimiter}${gitEnv.PATH ?? ""}` },
  });
}

const UNREADABLE = [
  ["a byte order mark", "LXR", `${BYTE_ORDER_MARK}SELECT 1;\n`],
  ["another dialect", "LXR", "SELECT $1;\n"],
  ["an unclosed bracket", "syntax-error", "SELECT (1;\n"],
];

for (const mode of ["auto", "enforcing"]) {
  for (const [cause, code, unreadable] of UNREADABLE) {
    const base = { "old.sql": unreadable, "other.sql": "SELECT 1;\n" };

    test(`sqruff ${mode} mode blocks a changed file that it could not read before either, because of ${cause}`, () => {
      const edit = { "old.sql": `${unreadable}SELECT (2;\n` };
      const { ok, blockingFindings, remedy } = checkChange(mode, { base, edit });
      assert.equal(ok, false);
      const [finding, ...others] = blockingFindings;
      assert.deepEqual(others, []);
      assert.deepEqual([finding.file, finding.code], ["old.sql", code]);
      for (const step of ["remove the mark", "dialect = <name>", "automation.json"]) {
        assert.ok(finding.message.includes(step), finding.message);
      }
      assert.ok(remedy.includes(`  old.sql:1 [${code}]`), remedy.join("\n"));
      assert.doesNotMatch(remedy.join("\n"), /Not a fix: .*exclusion/u);
    });

    test(`sqruff ${mode} mode passes a change that leaves the content of a file with ${cause} alone`, () => {
      const edit = { "other.sql": "SELECT 2;\n" };
      assert.equal(checkChange(mode, { base, edit }).ok, true);
      assert.equal(checkChange(mode, { base, rename: [["old.sql", "moved.sql"]], edit }).ok, true);
    });
  }

  test(`sqruff ${mode} mode passes a changed file once it can read it`, () => {
    const base = { "mark.sql": `${BYTE_ORDER_MARK}SELECT 1;\n`, "dialect.sql": "SELECT $1;\n" };
    const withoutMark = { "mark.sql": "SELECT 1;\n" };
    assert.equal(checkChange(mode, { base, edit: withoutMark }).ok, true);
    const withDialect = { ...base, ".sqruff": "[sqruff]\ndialect = postgres\n" };
    const edit = { "dialect.sql": "SELECT $2;\n" };
    assert.equal(checkChange(mode, { base: withDialect, edit }).ok, true);
  });
}
