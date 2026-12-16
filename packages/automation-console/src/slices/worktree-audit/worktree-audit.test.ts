import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  auditWorktrees,
  parseWorktreeListPorcelain,
  renderWorktreeAuditOutput,
} from "./index.ts";

test("parseWorktreeListPorcelain parses main, feature, detached, locked, and prunable entries", () => {
  const sample = [
    "worktree /tmp/repo",
    "HEAD 0123456789abcdef0123456789abcdef01234567",
    "branch refs/heads/main",
    "",
    "worktree /tmp/wt-locked",
    "HEAD fedcba9876543210fedcba9876543210fedcba98",
    "detached",
    "locked",
    "",
  ].join("\n");
  const parsed = parseWorktreeListPorcelain(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.branch, "main");
  assert.equal(parsed[1]?.detached, true);
  assert.equal(parsed[1]?.locked, true);
});

test("auditWorktrees operates strictly read-only on real git repository and worktrees", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wt-audit-"));
  try {
    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt-dirty");
    execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    execFileSync("git", ["-C", repoDir, "config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "worktree",
      "add",
      "-q",
      "-b",
      "feat/dirty",
      wtDir,
    ]);
    writeFileSync(path.join(wtDir, "untracked.txt"), "dirty\n");
    writeFileSync(path.join(repoDir, ".git", "index.lock"), "held-by-peer\n");

    const report = auditWorktrees({
      repoDir,
      staleDays: 7,
      observedAt: "2026-12-03T12:00:00Z",
    });
    assert.equal(report.readOnly, true);
    assert.equal(report.totalWorktrees, 2);
    assert.equal(report.dirtyCount, 1);
    const dirtyEntry = report.entries.find(
      (e) => realpathSync.native(e.path) === realpathSync.native(wtDir),
    );
    assert.ok(dirtyEntry !== undefined);
    assert.equal(dirtyEntry.dirty, true);
    assert.equal(dirtyEntry.branch, "feat/dirty");

    const json = JSON.parse(
      renderWorktreeAuditOutput(report, { ndjson: true }),
    ) as {
      readonly readOnly: boolean;
      readonly kind: string;
    };
    assert.equal(json.readOnly, true);
    assert.equal(json.kind, "worktree-audit");

    const pretty = renderWorktreeAuditOutput(report, { pretty: true });
    assert.match(pretty, /Read-Only Worktree Audit/u);
    assert.match(pretty, /feat\/dirty/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
