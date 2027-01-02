import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { STANDARDS_ROOT } from "../../scripts/standards-checkout-fixture.cjs";
import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { changeFixtureRepo, withTool, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const JQ_HOOK = ".lefthook/pre-commit/standards-lint-jq.sh";
const readStandards = (file) => fs.readFileSync(path.join(STANDARDS_ROOT, file), "utf8");

function checkChange(scenario, { tool, mode = "enforcing", standards = {} }) {
  const { dir, gitEnv, git } = changeFixtureRepo({
    ...scenario,
    base: { "README.md": "x\n", ...scenario.base },
  });
  git("add", "-A");
  const standardsDir = makeTemporaryDirectory("sa-data-std-");
  writeStandards(standardsDir, {
    ".yamllint.yaml": readStandards(".yamllint.yaml"),
    [JQ_HOOK]: readStandards(JQ_HOOK),
    ...standards,
  });
  return runStaticAnalysisCheck({
    tool,
    rootDir: dir,
    baseRef: "main",
    mode,
    standardsDir,
    env: gitEnv,
  });
}

const locate = ({ blockingFindings }) => blockingFindings.map(({ file, line }) => [file, line]);
const FILE = "data/a b.jsonl";
const checkRecords = (content, options) =>
  checkChange({ edit: { [FILE]: content } }, { tool: "jq", ...options });

for (const mode of ["auto", "enforcing"]) {
  test(
    `yamllint ${mode} mode blocks an invalid WinGet file that is the whole change, and passes a valid one`,
    withTool("yamllint"),
    () => {
      const valid = "properties:\n  resources: []\n";
      const check = (content) =>
        checkChange({ edit: { "setup.winget": content } }, { tool: "yamllint", mode });
      assert.deepEqual(locate(check(`${valid}  resources: []\n`)), [["setup.winget", 3]]);
      const { ok, skipped } = check(valid);
      assert.deepEqual({ ok, skipped }, { ok: true, skipped: false });
    },
  );

  test(`jq ${mode} mode blocks an invalid JSON Lines file that is the whole change, and passes a valid one`, () => {
    const result = checkRecords('{"id": 1}\n{"id": }\n{"id": 3}\n\n', { mode });
    assert.equal(result.ok, false);
    assert.deepEqual(locate(result), [
      [FILE, 2],
      [FILE, 4],
    ]);
    assert.match(result.blockingFindings[0].message, /Fix: write one complete JSON value/u);
    const { ok, skipped } = checkRecords('{"id": 1}\n', { mode });
    assert.deepEqual({ ok, skipped }, { ok: true, skipped: false });
  });

  test(`jq ${mode} mode keeps an old finding of a JSON Lines file that the change edits or renames`, () => {
    const base = { "old.jsonl": "{\n" };
    for (const scenario of [
      { edit: { "old.jsonl": '{\n{"id": 1}\n' } },
      { rename: [["old.jsonl", "moved.jsonl"]] },
    ]) {
      assert.equal(checkChange({ base, ...scenario }, { tool: "jq", mode }).ok, true);
    }
    const worse = checkChange({ base, edit: { "old.jsonl": "{\n[\n" } }, { tool: "jq", mode });
    assert.equal(worse.ok, false);
  });
}

for (const record of ["NaN", "[-NaN]", "01", "1.", "", '{"id": 1} {"id": 2}', '{"id":']) {
  test(`a JSON Lines record ${JSON.stringify(record)} is refused`, () => {
    assert.deepEqual(locate(checkRecords(`1\n${record}\n2\n`)), [[FILE, 2]]);
  });
}

for (const [what, content] of [
  ["without a record", ""],
  ["without a last line break", '{"id": 1}\n["two"]'],
  ["with Windows line breaks", '{"id": 1}\r\n{"id": 2}\r\n'],
  [
    "whose text looks like a refused number or a jq module",
    '"NaN, 01 and \\" 1."\n"include \\"x\\";"\n',
  ],
]) {
  test(`a JSON Lines file ${what} passes`, () => {
    assert.equal(checkRecords(content).ok, true);
  });
}

test("a standards checkout without the JSON Lines rule stops the check and names the rule", () => {
  assert.throws(
    () => checkRecords("1\n", { standards: { [JQ_HOOK]: "#!/bin/sh\n" } }),
    /check_json_lines of \.lefthook\/pre-commit\/standards-lint-jq\.sh .*Fix: .*Not a fix: /u,
  );
});
