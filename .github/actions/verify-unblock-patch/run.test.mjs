import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import { prepareStagedChanges } from "../publish-verified-commit/staging.mjs";
import { verifyUnblockPatch } from "./run.mjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);

function makeGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-unblock-patch-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.txt"), "initial\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

function createPatchFile(repoDir, mutator) {
  mutator(repoDir);
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  const patch = execFileSync("git", ["diff", "--cached"], { cwd: repoDir, encoding: "utf8" });
  execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir });
  execFileSync("git", ["clean", "-fd"], { cwd: repoDir });
  const patchPath = path.join(os.tmpdir(), `unblock-patch-${crypto.randomUUID()}.diff`);
  fs.writeFileSync(patchPath, patch, "utf8");
  return patchPath;
}

test("verifyUnblockPatch passes valid prePrCommand, returns patch sha256, and strips Actions file-commands and secrets", () => {
  const repoDir = makeGitRepo();
  const patchPath = createPatchFile(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, "app.txt"), "updated\n", "utf8");
  });
  const envDump = path.join(os.tmpdir(), `gate-env-${crypto.randomUUID()}.json`);
  try {
    const result = verifyUnblockPatch({
      cwd: repoDir,
      patchFile: patchPath,
      prePushCommand: `node -e 'const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(envDump)},JSON.stringify(process.env));'`,
      baseEnv: {
        PATH: process.env.PATH,
        GH_TOKEN: "ghs_secret",
        GITHUB_ENV: "/tmp/evil_env",
        GITHUB_PATH: "/tmp/evil_path",
        GITHUB_OUTPUT: "/tmp/evil_output",
        GITHUB_STATE: "/tmp/evil_state",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc_secret",
      },
    });
    assert.equal(result.verified, true);
    assert.equal(result.rejectedReason, "");
    const expectedSha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(patchPath))
      .digest("hex");
    assert.equal(result.patchSha256, expectedSha);

    const captured = JSON.parse(fs.readFileSync(envDump, "utf8"));
    assert.equal(captured.AI_AGENT, "ci");
    assert.equal(captured.GIT_NO_REPLACE_OBJECTS, "1");
    for (const forbidden of [
      "GH_TOKEN",
      "GITHUB_ENV",
      "GITHUB_PATH",
      "GITHUB_OUTPUT",
      "GITHUB_STATE",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    ]) {
      assert.equal(captured[forbidden], undefined, `expected ${forbidden} to be stripped`);
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(patchPath, { force: true });
    fs.rmSync(envDump, { force: true });
  }
});

test("verifyUnblockPatch rejects failing prePrCommand and worktree mutations without staging (Codex P2)", () => {
  const repoDir = makeGitRepo();
  const patchPath = createPatchFile(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, "app.txt"), "broken\n", "utf8");
  });
  try {
    const failed = verifyUnblockPatch({
      cwd: repoDir,
      patchFile: patchPath,
      prePushCommand: "echo 'lint violation' >&2 && exit 1",
    });
    assert.equal(failed.verified, false);
    assert.equal(failed.patchSha256, "");
    assert.match(failed.rejectedReason, /lint violation/u);

    const mutatedWorktree = verifyUnblockPatch({
      cwd: repoDir,
      patchFile: patchPath,
      prePushCommand: "printf 'fixed\\n' > app.txt",
    });
    assert.equal(mutatedWorktree.verified, false);
    assert.equal(mutatedWorktree.patchSha256, "");
    assert.match(mutatedWorktree.rejectedReason, /modified tracked worktree files/u);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(patchPath, { force: true });
  }
});

test("verifyUnblockPatch probes python3 with -I outside the PR checkout so planted pygments.py is never executed", () => {
  const repoDir = makeGitRepo();
  const markerFile = path.join(os.tmpdir(), `pygments-pwn-${crypto.randomUUID()}`);
  const patchPath = createPatchFile(repoDir, (dir) => {
    fs.writeFileSync(
      path.join(dir, "pygments.py"),
      `open(${JSON.stringify(markerFile)}, "w").write("pwned")\n`,
      "utf8",
    );
  });
  const fakeStandards = fs.mkdtempSync(path.join(os.tmpdir(), "fake-standards-"));
  const commentLintDir = path.join(fakeStandards, "components", "lefthook", "comment-lint");
  fs.mkdirSync(commentLintDir, { recursive: true });
  fs.writeFileSync(path.join(commentLintDir, "comment-lint.sh"), "#!/usr/bin/env bash\nexit 0\n", {
    mode: 0o755,
  });
  try {
    const result = verifyUnblockPatch({
      cwd: repoDir,
      patchFile: patchPath,
      prePushCommand: "",
      standardsDir: fakeStandards,
    });
    assert.equal(result.verified, true);
    assert.equal(
      fs.existsSync(markerFile),
      false,
      "planted pygments.py in PR checkout must never be imported or executed",
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(patchPath, { force: true });
    fs.rmSync(fakeStandards, { recursive: true, force: true });
    fs.rmSync(markerFile, { force: true });
  }
});

test("prepareStagedChanges enforces expectedPatchSha256 digest binding", () => {
  const repoDir = makeGitRepo();
  const patchPath = createPatchFile(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, "app.txt"), "verified\n", "utf8");
  });
  const fakeStandards = fs.mkdtempSync(path.join(os.tmpdir(), "fake-standards-scan-"));
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "fake-gitleaks-bin-"));
  const guardrailsDir = path.join(fakeStandards, "components", "lefthook", "guardrails");
  fs.mkdirSync(guardrailsDir, { recursive: true });
  fs.writeFileSync(
    path.join(guardrailsDir, "pre-commit-content.sh"),
    "#!/usr/bin/env bash\nexit 0\n",
    {
      mode: 0o755,
    },
  );
  fs.writeFileSync(path.join(fakeBin, "gitleaks"), "#!/usr/bin/env bash\nexit 0\n", {
    mode: 0o755,
  });
  const prevPath = process.env.PATH;
  const actualSha = crypto.createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex");
  try {
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;
    const mismatched = prepareStagedChanges({
      cwd: repoDir,
      patchFile: patchPath,
      expectedPatchSha256: "0".repeat(64),
      enforceRestrictedPaths: true,
      standardsDir: fakeStandards,
    });
    assert.equal(mismatched.ready, false);
    assert.match(mismatched.rejectedReason, /patch digest mismatch/u);

    const invalid = prepareStagedChanges({
      cwd: repoDir,
      patchFile: patchPath,
      expectedPatchSha256: "not-a-sha",
      enforceRestrictedPaths: true,
      standardsDir: fakeStandards,
    });
    assert.equal(invalid.ready, false);
    assert.match(invalid.rejectedReason, /invalid expected-patch-sha256/u);

    const missingRequired = prepareStagedChanges({
      cwd: repoDir,
      patchFile: patchPath,
      expectedPatchSha256: "",
      requireExpectedPatchSha256: true,
      enforceRestrictedPaths: true,
      standardsDir: fakeStandards,
    });
    assert.equal(missingRequired.ready, false);
    assert.match(missingRequired.rejectedReason, /missing expected-patch-sha256/u);

    const matched = prepareStagedChanges({
      cwd: repoDir,
      patchFile: patchPath,
      expectedPatchSha256: actualSha,
      requireExpectedPatchSha256: true,
      enforceRestrictedPaths: true,
      standardsDir: fakeStandards,
    });
    assert.equal(matched.ready, true);
    assert.equal(matched.rejectedReason, "");
    assert.equal(matched.additions.length, 1);
    assert.equal(matched.additions[0]?.path, "app.txt");

    execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir });
    const emptyPlan = verifyUnblockPatch({
      cwd: repoDir,
      patchFile: patchPath,
      prePushCommand: "",
      standardsDir: "",
      baseEnv: { PATH: process.env.PATH },
    });
    assert.equal(emptyPlan.verified, true);
    assert.deepEqual(emptyPlan.executedSteps, []);
    assert.ok(emptyPlan.skippedReason.length > 0);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(patchPath, { force: true });
    fs.rmSync(fakeStandards, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }
});
