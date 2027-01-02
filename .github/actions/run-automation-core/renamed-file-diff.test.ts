import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { executeCommandAsync } from "./cli.ts";
import "#scripts/use-text-rules-fixture.cjs";

const load = createRequire(import.meta.url);
const { parseWorkflow } = load("../../scripts/workflow-yaml.cjs");
const { steps } = parseWorkflow(
  readFileSync(new URL("../../workflows/_resolve-pr-context.yml", import.meta.url), "utf8"),
).jobs["resolve-pr-context"];
const EXTRACT_PATCHES: string = steps.find(
  ({ name }: { name?: string }) => name === "Extract diff patches for selected paths",
).run;

const TEXT = Array.from({ length: 20 }, (_, line) => `line ${line}\n`).join("");
const EDITED = TEXT.replace("line 5\n", "changed 5\n").replace("line 9\n", "");

type Files = Readonly<Record<string, string>>;

async function reviewChange(t: TestContext, before: Files, after: Files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "renamed-file-diff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "repository");
  const git = (...args: readonly string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const treeOf = (files: Files): string => {
    git("rm", "-r", "--quiet", "--force", "--ignore-unmatch", ".");
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
      writeFileSync(path.join(cwd, name), content);
    }
    git("add", "--all");
    return git("write-tree").trim();
  };
  mkdirSync(cwd);
  git("init", "--quiet");
  const trees = [treeOf(before), treeOf(after)] as const;

  const output = (name: string, content: string) => {
    writeFileSync(path.join(root, name), content);
    return path.join(root, name);
  };
  const listing = ["--no-abbrev", "-z", "--find-renames", "--find-copies-harder", ...trees];
  const diff = {
    rawFile: output("raw", git("diff", "--raw", ...listing)),
    numstatFile: output("numstat", git("diff", "--numstat", ...listing)),
  };
  const PATHS_FILE = path.join(root, "paths");
  const RENAMES_FILE = path.join(root, "renames");
  const PATCH_FILE = path.join(root, "patch");
  const contextOutDir = path.join(root, "context");
  const run = (command: string, payload: Readonly<Record<string, unknown>>) =>
    executeCommandAsync({ command, workspaceDir: cwd, payload: { ...diff, ...payload } });
  await run("select-diff-paths", { pathsOutputFile: PATHS_FILE, renamesOutputFile: RENAMES_FILE });
  execFileSync("bash", ["-c", EXTRACT_PATCHES], {
    cwd,
    env: {
      ...process.env,
      MERGE_BASE: trees[0],
      HEAD_SHA: trees[1],
      PATHS_FILE,
      RENAMES_FILE,
      PATCH_FILE,
    },
  });
  await run("partition-pr-diff", { patchFile: PATCH_FILE, contextOutDir });
  const summary = JSON.parse(
    readFileSync(path.join(contextOutDir, "partition-summary.json"), "utf8"),
  );
  return {
    shown: readFileSync(path.join(contextOutDir, "pr.diff"), "utf8"),
    unseen: summary.unseen_files.map(({ reason }: { reason: string }) => reason),
  };
}

test("a renamed file with edits is shown as an edit and leaves nothing unseen", async (t) => {
  const { shown, unseen } = await reviewChange(t, { "src/a b.ts": TEXT }, { "src/new.ts": EDITED });
  assert.match(shown, /^--- a\/src\/a b\.ts\t?$/mu);
  assert.match(shown, /^-line 5$/mu);
  assert.match(shown, /^-line 9$/mu);
  assert.match(shown, /^\+changed 5$/mu);
  assert.doesNotMatch(shown, /^\+line 19$/mu);
  assert.deepEqual(unseen, []);
});

for (const [label, text, reasons] of [
  ["unchanged", TEXT, []],
  ["with edits", EDITED, ["its removed lines are not in the diff"]],
] as const) {
  test(`a file that moves ${label} into the review policy is shown whole, also when a new file has the name of its old folder`, async (t) => {
    const { shown, unseen } = await reviewChange(
      t,
      { "notes/a.md": TEXT },
      { "docs/review/code-review.md": text, notes: "new\n" },
    );
    assert.match(shown, /^\+line 19$/mu);
    assert.deepEqual(unseen, reasons);
  });
}

test("a deleted file is shown when a renamed file that only adds lines looks like it", async (t) => {
  const { shown, unseen } = await reviewChange(
    t,
    { "src/a.ts": TEXT, "src/b.ts": TEXT.replace("line 3\n", "other 3\n") },
    { "src/c.ts": `${TEXT}line 20\n` },
  );
  assert.match(shown, /^--- a\/src\/b\.ts$/mu);
  assert.match(shown, /^-other 3$/mu);
  assert.match(shown, /^\+line 20$/mu);
  assert.deepEqual(unseen, []);
});
