import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { changeFixtureRepo, writeFiles } from "../actions/check-static-analysis/git-fixture.mjs";
import { judgeReader } from "./check-standards-reader.ts";
import temporaryDirectories from "./temporary-directories.cjs";

const RUFF = ".github/actions/ruff/action.yml";
const MOVED_RUFF = ".github/actions/python.yml";
const NOTES = "docs/notes.md";

function judge(reads: string, change: Readonly<Record<string, unknown>>) {
  const { dir, git } = changeFixtureRepo({
    base: { [RUFF]: "runs: ruff\n", [NOTES]: "notes\n" },
    ...change,
  });
  git("add", "--all");
  git("commit", "--quiet", "--message=change");
  git("clean", "--quiet", "--force", "-d");
  const standards = temporaryDirectories.makeTemporaryDirectory("standards-reader-test-");
  writeFiles(standards, {
    "docs/conventions/ecosystems/ecosystem-commands.test.mjs": `
import { existsSync, readFileSync } from "node:fs";
const read = process.env.CI_WORKFLOWS_DIR + "/${reads}";
if (!existsSync(read)) throw new Error("ci-workflows has no ${reads}");
if (read.endsWith(".yml") && !readFileSync(read, "utf8").includes("ruff")) throw new Error("no ruff");
`,
  });
  return judgeReader({
    root: dir,
    base: "HEAD~1",
    standards,
    plugins: path.join(standards, "plugins"),
  });
}

test("a move of a file that standards reads blocks and names the file and the fix", () => {
  const { blocks, message } = judge(RUFF, {
    rename: [
      [RUFF, MOVED_RUFF],
      [NOTES, "docs/other.md"],
    ],
  });
  assert.equal(blocks, true);
  assert.ok(message.includes(`::${RUFF} moved to ${MOVED_RUFF}. Rule: `), message);
  assert.match(message, /Fix: keep the old file .* Not a fix: /u);
});

test("a deleted file is named when standards asks for its folder", () => {
  const { blocks, message } = judge(path.dirname(RUFF), { remove: [RUFF] });
  assert.equal(blocks, true);
  assert.ok(message.includes(`::${RUFF} is gone. `), message);
});

test("a changed text that standards reads blocks", () => {
  const { blocks, message, output } = judge(RUFF, { edit: { [RUFF]: "runs: other\n" } });
  assert.equal(blocks, true);
  assert.match(message, /::The output above names the cause\. /u);
  assert.match(output, /no ruff/u);
});

test("the stated fix, the old file next to the new one, passes", () => {
  const { blocks, message } = judge(RUFF, { edit: { [MOVED_RUFF]: "runs: ruff\n" } });
  assert.equal(blocks, false);
  assert.match(message, /passes with this change/u);
});

test("a check that already fails without the change warns and does not block", () => {
  const { blocks, message } = judge("gone.yml", { rename: [[RUFF, MOVED_RUFF]] });
  assert.equal(blocks, false);
  assert.match(message, /^::warning .*also fails without this change.* Not a fix: /u);
});
