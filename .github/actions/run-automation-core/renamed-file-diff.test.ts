import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { executeCommandAsync } from "./cli.ts";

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

async function reviewMove(
  t: TestContext,
  { from, to, text }: { readonly from: string; readonly to: string; readonly text: string },
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "renamed-file-diff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "repository");
  const git = (...args: readonly string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const put = (name: string, content: string) => {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), content);
    git("add", "--all");
  };
  mkdirSync(cwd);
  git("init", "--quiet");
  put(from, TEXT);
  const before = git("write-tree").trim();
  rmSync(path.join(cwd, from));
  put(to, text);
  const trees = [before, git("write-tree").trim()] as const;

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
  const PATCH_FILE = path.join(root, "patch");
  const contextOutDir = path.join(root, "context");
  const run = (command: string, payload: Readonly<Record<string, unknown>>) =>
    executeCommandAsync({ command, workspaceDir: cwd, payload: { ...diff, ...payload } });
  await run("select-diff-paths", { pathsOutputFile: PATHS_FILE });
  execFileSync("bash", ["-c", EXTRACT_PATCHES], {
    cwd,
    env: { ...process.env, MERGE_BASE: trees[0], HEAD_SHA: trees[1], PATHS_FILE, PATCH_FILE },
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
  const { shown, unseen } = await reviewMove(t, {
    from: "src/old.ts",
    to: "src/new.ts",
    text: EDITED,
  });
  assert.match(shown, /^rename from src\/old\.ts$/mu);
  assert.match(shown, /^-line 5$/mu);
  assert.match(shown, /^-line 9$/mu);
  assert.match(shown, /^\+changed 5$/mu);
  assert.deepEqual(unseen, []);
});

test("a file that a rename turns into a review policy is shown whole, and its removed lines stay unseen", async (t) => {
  const { shown, unseen } = await reviewMove(t, {
    from: "docs/notes.md",
    to: "docs/review/code-review.md",
    text: EDITED,
  });
  assert.match(shown, /^\+line 19$/mu);
  assert.deepEqual(unseen, ["its removed lines are not in the diff"]);
});
