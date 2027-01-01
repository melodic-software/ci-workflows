import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { UPSTREAM_PROMPT_CATALOG } from "../src/capabilities/ad-hoc/index.ts";
import {
  TEXT_RULES,
  TEXT_RULES_STANDARDS_DIR,
} from "../src/shared/text-rules/text-rules.fixture.ts";
import {
  DEFAULT_BRANCH,
  DEFAULT_TITLE,
  renderUpstreamSyncPrBody,
  resolveCleanupDir,
  runUpstreamPromptSyncStep,
  SOURCE_REPO,
  UPSTREAM_LOCK_REL_PATH,
  UPSTREAM_PROMPTS_REL_DIR,
} from "./run-upstream-prompt-sync-step.mjs";
import { checkUpstreamPrompts, syncUpstreamPromptsFromDir } from "./sync-upstream-prompts.mjs";

const SOURCE_REL_DIR = ".work/agent-prompts";
const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const [CHANGED_PROMPT, UNCHANGED_PROMPT] = UPSTREAM_PROMPT_CATALOG;
const promptPath = (entry) => `packages/automation-core/prompts/upstream/${entry.fileName}`;

function git(cwd, ...args) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function commitAll(cwd, message) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function createSyncedWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "upstream-prompt-sync-step-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceDir = join(root, "workspace");
  const sourceDir = join(workspaceDir, SOURCE_REL_DIR);
  const targetDir = join(workspaceDir, UPSTREAM_PROMPTS_REL_DIR);
  mkdirSync(sourceDir, { recursive: true });
  git(workspaceDir, "init", "-q");
  git(sourceDir, "init", "-q");
  for (const entry of UPSTREAM_PROMPT_CATALOG) {
    writeText(join(sourceDir, entry.sourcePath), `# ${entry.fileName}\n`);
  }
  const pinnedCommit = commitAll(sourceDir, "seed prompts");
  syncUpstreamPromptsFromDir({ sourceDir, targetDir });
  writeText(join(workspaceDir, ".gitignore"), ".work/\n");
  commitAll(workspaceDir, "seed snapshots");

  const outputPath = join(root, "github-output");
  const bodyPath = join(root, "nested", "pr-body.md");
  return {
    root,
    workspaceDir,
    sourceDir,
    targetDir,
    pinnedCommit,
    bodyPath,
    env: {
      STANDARDS_DIR: TEXT_RULES_STANDARDS_DIR,
      WORKSPACE_DIR: workspaceDir,
      SOURCE_DIR: SOURCE_REL_DIR,
      CLEANUP_SOURCE_DIR: SOURCE_REL_DIR,
      GITHUB_OUTPUT: outputPath,
      PR_BODY_PATH: bodyPath,
    },
    readOutputs: () =>
      Object.fromEntries(
        readFileSync(outputPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => {
            const separator = line.indexOf("=");
            return [line.slice(0, separator), line.slice(separator + 1)];
          }),
      ),
  };
}

function changeUpstreamPrompt(sourceDir) {
  writeText(join(sourceDir, CHANGED_PROMPT.sourcePath), "# Revised upstream procedure\n");
  return commitAll(sourceDir, "revise prompt");
}

test("constants match the published sync contract", () => {
  assert.equal(DEFAULT_BRANCH, "chore/sync-upstream-prompts");
  assert.equal(DEFAULT_TITLE, "chore(automation-core): sync upstream agent-prompts snapshots");
  assert.equal(SOURCE_REPO, "melodic-software/agent-prompts");
  assert.equal(UPSTREAM_PROMPTS_REL_DIR, "packages/automation-core/prompts/upstream");
  assert.equal(
    UPSTREAM_LOCK_REL_PATH,
    "packages/automation-core/prompts/upstream/upstream.lock.json",
  );
});

test("an unchanged upstream reports no drift, writes no PR body and removes the checkout", (t) => {
  const fixture = createSyncedWorkspace(t);

  assert.equal(runUpstreamPromptSyncStep(fixture.env), 0);

  assert.deepEqual(fixture.readOutputs(), {
    drifted: "false",
    "source-commit": fixture.pinnedCommit,
    "short-commit": fixture.pinnedCommit.slice(0, 12),
  });
  assert.equal(existsSync(fixture.bodyPath), false);
  assert.equal(existsSync(fixture.sourceDir), false);
  assert.equal(git(fixture.workspaceDir, "status", "--porcelain"), "");
});

test("a changed prompt reports drift with a verified lock, publish outputs and no leftover checkout", (t) => {
  const fixture = createSyncedWorkspace(t);
  const newCommit = changeUpstreamPrompt(fixture.sourceDir);

  assert.equal(runUpstreamPromptSyncStep(fixture.env), 0);

  const shortCommit = newCommit.slice(0, 12);
  assert.deepEqual(fixture.readOutputs(), {
    drifted: "true",
    "source-commit": newCommit,
    "short-commit": shortCommit,
    branch: "chore/sync-upstream-prompts",
    title: "chore(automation-core): sync upstream agent-prompts snapshots",
    "commit-message": `chore(automation-core): sync upstream agent-prompts snapshots (${shortCommit})`,
    "body-path": fixture.bodyPath,
  });
  const checked = checkUpstreamPrompts({ targetDir: fixture.targetDir });
  assert.equal(checked.ok, true, checked.errors.join("\n"));
  assert.equal(checked.lock.sourceCommit, newCommit);
  assert.equal(existsSync(fixture.sourceDir), false);

  const body = readFileSync(fixture.bodyPath, "utf8");
  assert.ok(body.includes(fixture.pinnedCommit));
  assert.ok(body.includes(newCommit));
  assert.ok(body.includes(promptPath(CHANGED_PROMPT)));
  assert.equal(body.includes(promptPath(UNCHANGED_PROMPT)), false);
});

test("an upstream commit that leaves every prompt alone restores the lock and reports no drift", (t) => {
  const fixture = createSyncedWorkspace(t);
  const newCommit = commitAll(fixture.sourceDir, "unrelated change");

  assert.equal(runUpstreamPromptSyncStep(fixture.env), 0);

  assert.deepEqual(fixture.readOutputs(), {
    drifted: "false",
    "source-commit": newCommit,
    "short-commit": newCommit.slice(0, 12),
  });
  assert.equal(existsSync(fixture.bodyPath), false);
  assert.equal(git(fixture.workspaceDir, "status", "--porcelain"), "");
  assert.equal(
    checkUpstreamPrompts({ targetDir: fixture.targetDir }).lock.sourceCommit,
    fixture.pinnedCommit,
  );
});

test("a corrupted lockfile with unchanged prompts is repaired and reported as drift", (t) => {
  const fixture = createSyncedWorkspace(t);
  writeText(join(fixture.workspaceDir, UPSTREAM_LOCK_REL_PATH), "{not-valid-json\n");
  commitAll(fixture.workspaceDir, "corrupt lockfile");

  assert.equal(runUpstreamPromptSyncStep(fixture.env), 0);

  assert.equal(fixture.readOutputs().drifted, "true");
  const checked = checkUpstreamPrompts({ targetDir: fixture.targetDir });
  assert.equal(checked.ok, true, checked.errors.join("\n"));
  assert.match(readFileSync(fixture.bodyPath, "utf8"), /Repaired invalid lockfile/u);
});

test("a dry run reports drift without publish outputs or a PR body", (t) => {
  const fixture = createSyncedWorkspace(t);
  const newCommit = changeUpstreamPrompt(fixture.sourceDir);

  assert.equal(runUpstreamPromptSyncStep({ ...fixture.env, DRY_RUN: "true" }), 0);

  assert.deepEqual(fixture.readOutputs(), {
    drifted: "true",
    "source-commit": newCommit,
    "short-commit": newCommit.slice(0, 12),
  });
  assert.equal(existsSync(fixture.bodyPath), false);
  assert.equal(existsSync(fixture.sourceDir), false);
});

test("a missing required path stops the step before it changes a snapshot", (t) => {
  const fixture = createSyncedWorkspace(t);
  changeUpstreamPrompt(fixture.sourceDir);

  for (const name of ["SOURCE_DIR", "PR_BODY_PATH"]) {
    assert.throws(
      () => runUpstreamPromptSyncStep({ ...fixture.env, [name]: "" }),
      new RegExp(`${name} is required`, "u"),
    );
  }
  assert.equal(git(fixture.workspaceDir, "status", "--porcelain"), "");
});

test("an unsafe CLEANUP_SOURCE_DIR is refused before anything is synced or deleted", (t) => {
  const fixture = createSyncedWorkspace(t);
  changeUpstreamPrompt(fixture.sourceDir);
  const outsideDir = join(fixture.root, "outside");
  const outsideFile = join(outsideDir, "keep.txt");
  writeText(outsideFile, "keep\n");
  symlinkSync(outsideDir, join(fixture.workspaceDir, ".work", "escape"));

  const unsafeDirs = [
    "..",
    "../outside",
    ".work/../../outside",
    ".",
    ".work/..",
    ".git",
    ".git/objects",
    outsideDir,
    fixture.sourceDir,
    ".work/escape",
  ];
  for (const cleanupDir of unsafeDirs) {
    assert.throws(
      () => runUpstreamPromptSyncStep({ ...fixture.env, CLEANUP_SOURCE_DIR: cleanupDir }),
      /CLEANUP_SOURCE_DIR must be a relative path inside the workspace/u,
      cleanupDir,
    );
  }
  assert.equal(readFileSync(outsideFile, "utf8"), "keep\n");
  assert.equal(existsSync(fixture.sourceDir), true);
  assert.equal(git(fixture.workspaceDir, "status", "--porcelain"), "");
});

test("resolveCleanupDir refuses a path below a symlink that leaves the workspace", (t) => {
  const { root, workspaceDir } = createSyncedWorkspace(t);
  mkdirSync(join(root, "outside", "child"), { recursive: true });
  symlinkSync(join(root, "outside"), join(workspaceDir, "linked"));

  assert.throws(() => resolveCleanupDir(workspaceDir, "linked/child"), /inside the workspace/u);
  assert.equal(resolveCleanupDir(workspaceDir, ""), "");
});

test("the PR body carries the required sections in order", () => {
  const body = renderUpstreamSyncPrBody(
    {
      previousCommit: OLD_SHA,
      sourceCommit: NEW_SHA,
      changedPrompts: [promptPath(CHANGED_PROMPT)],
    },
    TEXT_RULES,
  );

  assert.deepEqual(body.match(/^## .+$/gmu), ["## Summary", "## Verification", "## Risk"]);
  assert.ok(body.includes(`\`${OLD_SHA}\` -> \`${NEW_SHA}\``));
  assert.match(body, /`verify:upstream-prompts`.*passed/u);
});
