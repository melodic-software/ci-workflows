import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareStagedChanges } from "./staging.mjs";

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-pre-push-gate-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  fs.writeFileSync(path.join(dir, "app.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

function makeStubStandards(dir) {
  const standardsDir = path.join(dir, ".stub-standards");
  const contentScan = path.join(
    standardsDir,
    "components/lefthook/guardrails/pre-commit-content.sh",
  );
  fs.mkdirSync(path.dirname(contentScan), { recursive: true });
  fs.writeFileSync(contentScan, "#!/usr/bin/env bash\nexit 0\n", {
    mode: 0o755,
  });
  return standardsDir;
}

function makeSamplePatch(dir) {
  const patchPath = path.join(dir, ".sample.patch");
  fs.writeFileSync(
    patchPath,
    [
      "diff --git a/app.txt b/app.txt",
      "--- a/app.txt",
      "+++ b/app.txt",
      "@@ -1 +1,2 @@",
      " hello",
      "+world",
      "",
    ].join("\n"),
    "utf8",
  );
  return patchPath;
}

function isGitleaksInstalled() {
  try {
    execFileSync("gitleaks", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("prepareStagedChanges enforces prePushCommand gate, strips tokens, and resets working tree on failure", (t) => {
  if (!isGitleaksInstalled()) {
    t.skip("gitleaks binary not installed in this environment");
    return;
  }
  const dir = initTempGitRepo();
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-pre-push-fixtures-"));
  const standardsDir = makeStubStandards(fixtureDir);
  const patchFile = makeSamplePatch(fixtureDir);
  const prevGhToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "ghs_must_not_leak";
  try {
    const blocked = prepareStagedChanges({
      cwd: dir,
      patchFile,
      enforceRestrictedPaths: true,
      standardsDir,
      runPrePushGate: true,
      prePushCommand: 'echo "lint violation on app.txt:2" >&2; exit 1',
    });
    assert.equal(blocked.ready, false);
    assert.match(
      blocked.rejectedReason,
      /pre-push verification gate failed \(checks\.prePrCommand\)/u,
    );
    assert.match(blocked.rejectedReason, /lint violation on app\.txt:2/u);
    assert.equal(fs.readFileSync(path.join(dir, "app.txt"), "utf8"), "hello\n");

    const passed = prepareStagedChanges({
      cwd: dir,
      patchFile,
      enforceRestrictedPaths: true,
      standardsDir,
      runPrePushGate: true,
      prePushCommand: 'test -z "$GH_TOKEN" && test "$AI_AGENT" = "ci"',
    });
    assert.equal(passed.ready, true);
    assert.equal(passed.rejectedReason, "");
    assert.equal(passed.additions.length, 1);
  } finally {
    if (prevGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = prevGhToken;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
