import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { changeFixtureRepo, writePinnedTool, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const FINDS_DOLLARS_AND_CARRIAGE_RETURNS = `#!${process.execPath}
const { readFileSync } = require("node:fs");
const files = process.argv.slice(process.argv.indexOf("--") + 1);
const findingAt = (line, code) => ({ range: { start: { line } }, message: "planted", code });
const findingsIn = (text) => [
  ...(text.includes("$") ? [findingAt(1, "LXR")] : []),
  ...(text.includes("\\r") ? [findingAt(1, "LT01")] : []),
];
const report = Object.fromEntries(files.map((file) => [file, findingsIn(readFileSync(file, "utf8"))]));
console.log(JSON.stringify(report));
process.exitCode = Object.values(report).some((found) => found.length > 0) ? 1 : 0;
`;

const BASE = { ".gitattributes": "db/*.sql text eol=crlf\n", "db/old.sql": "SELECT $1;\n" };
const MOVED = "db/moved.sql";

function renameFile({ mode, folder = "", change = () => {} }) {
  const { dir, gitEnv, git } = changeFixtureRepo({ base: BASE, rename: [["db/old.sql", MOVED]] });
  const moved = path.join(dir, MOVED);
  fs.rmSync(moved);
  git("checkout", "--", MOVED);
  assert.equal(fs.readFileSync(moved, "utf8"), "SELECT $1;\r\n");
  change(moved);
  const bin = makeTemporaryDirectory("sa-eol-bin-");
  writePinnedTool(bin, "sqruff", FINDS_DOLLARS_AND_CARRIAGE_RETURNS);
  const standardsDir = makeTemporaryDirectory("sa-eol-std-");
  writeStandards(standardsDir, { "components/lefthook/sqruff.cfg": "[sqruff]\n" });
  return runStaticAnalysisCheck({
    tool: "sqruff",
    rootDir: path.join(dir, folder),
    baseRef: "main",
    mode,
    standardsDir,
    env: { ...gitEnv, PATH: `${bin}${path.delimiter}${gitEnv.PATH ?? ""}` },
  });
}

const codes = (findings) => findings.map(({ code }) => code).sort();

for (const mode of ["auto", "enforcing"]) {
  for (const folder of ["", "db"]) {
    test(`${mode} mode in folder "${folder}" keeps the findings of a file that is only renamed and that Git checks out with other line endings`, () => {
      const { ok, advisoryFindings, remedy } = renameFile({ mode, folder });
      assert.equal(ok, true, remedy.join("\n"));
      assert.deepEqual(codes(advisoryFindings), ["LT01", "LXR"]);
    });
  }

  test(`${mode} mode keeps the finding of a renamed file whose line endings Git has not converted yet`, () => {
    const change = (file) => fs.writeFileSync(file, "SELECT $1;\n");
    assert.equal(renameFile({ mode, change }).ok, true);
  });

  test(`${mode} mode blocks a renamed file that it cannot read once its content changes`, () => {
    const change = (file) => fs.appendFileSync(file, "SELECT 2;\r\n");
    const { ok, blockingFindings } = renameFile({ mode, change });
    assert.equal(ok, false);
    assert.deepEqual(codes(blockingFindings), ["LXR"]);
  });
}
