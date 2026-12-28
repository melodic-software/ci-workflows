"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { NO_GIT_CONFIG } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

Object.assign(process.env, NO_GIT_CONFIG);

const REPO_ROOT = path.join(__dirname, "..", "..");
const DISPATCH_BASH = path.join(
  REPO_ROOT,
  ".github/actions/run-automation-script/dispatch-bash.sh",
);

function initRepo(prefix) {
  const repoDir = makeTemporaryDirectory(prefix);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  return { repoDir, git };
}

function runApplyPriorPatch(repoDir, patchDir, patchName) {
  return execFileSync("bash", [DISPATCH_BASH], {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...process.env,
      AUTOMATION_SCRIPT: "agent-stage-apply-prior-patch.sh",
      PATCH_DIR: patchDir,
      PATCH_NAME: patchName,
      FALLBACK_REASON: "limit-stop",
    },
  });
}

test("agent-stage-apply-prior-patch.sh blocks retargeted symlinks, renames from instruction/restricted paths, and dependency manifests", () => {
  const { repoDir, git } = initRepo("prior-patch-sec-");
  const patchDir = makeTemporaryDirectory("prior-patch-dir-");

  fs.writeFileSync(path.join(repoDir, "app.txt"), "base\n");
  fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "repo instructions\n");
  fs.writeFileSync(path.join(repoDir, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
  fs.symlinkSync("app.txt", path.join(repoDir, "tracked-link"));
  git("add", "app.txt", "AGENTS.md", "package.json", "tracked-link");
  git("commit", "-q", "-m", "init");

  fs.unlinkSync(path.join(repoDir, "tracked-link"));
  fs.symlinkSync("/etc/passwd", path.join(repoDir, "tracked-link"));
  const symlinkPatch = `${git("diff", "HEAD")}\n`;
  git("reset", "--hard", "HEAD");
  fs.writeFileSync(path.join(patchDir, "symlink.patch"), symlinkPatch);
  runApplyPriorPatch(repoDir, patchDir, "symlink.patch");
  assert.equal(fs.readlinkSync(path.join(repoDir, "tracked-link")), "app.txt");
  assert.equal(git("status", "--porcelain"), "");

  git("mv", "AGENTS.md", "notes.txt");
  const renamePatch = `${git("diff", "--cached", "-M", "HEAD")}\n`;
  git("reset", "--hard", "HEAD");
  fs.writeFileSync(path.join(patchDir, "rename.patch"), renamePatch);
  runApplyPriorPatch(repoDir, patchDir, "rename.patch");
  assert.equal(fs.existsSync(path.join(repoDir, "AGENTS.md")), true);
  assert.equal(fs.existsSync(path.join(repoDir, "notes.txt")), false);
  assert.equal(git("status", "--porcelain"), "");

  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    '{"name":"demo","version":"1.0.0","dependencies":{"left-pad":"1.0.0"}}\n',
  );
  const manifestPatch = `${git("diff", "HEAD")}\n`;
  git("reset", "--hard", "HEAD");
  fs.writeFileSync(path.join(patchDir, "manifest.patch"), manifestPatch);
  runApplyPriorPatch(repoDir, patchDir, "manifest.patch");
  assert.equal(
    fs.readFileSync(path.join(repoDir, "package.json"), "utf8"),
    '{"name":"demo","version":"1.0.0"}\n',
  );
  assert.equal(git("status", "--porcelain"), "");
});

test("agent-stage-export-patch.sh emits patch-kind=none when workspace has no diff", () => {
  const { repoDir, git } = initRepo("export-none-");
  const tempDir = makeTemporaryDirectory("export-none-tmp-");
  const outputFile = path.join(tempDir, "github-output.txt");
  fs.writeFileSync(outputFile, "");

  fs.writeFileSync(path.join(repoDir, "app.txt"), "clean\n");
  git("add", "app.txt");
  git("commit", "-q", "-m", "init");
  const baseSha = git("rev-parse", "HEAD");

  execFileSync("bash", [path.join(REPO_ROOT, ".github/scripts/agent-stage-export-patch.sh")], {
    cwd: repoDir,
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: tempDir,
      STAGE: "work-implementation",
      LEG_ID: "p01-primary",
      RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
      STAGE_OUTCOME: "success",
    },
  });

  const outputs = fs.readFileSync(outputFile, "utf8");
  assert.match(outputs, /^patch-kind=none$/mu);
  assert.equal(outputs.includes("artifact-name="), false);
});
