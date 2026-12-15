import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createLocalWorktreeCollector,
  createMonitorDaemon,
  resolveLocalRepoCloneDir,
} from "./index.mjs";

const MS_PER_DAY = 86_400_000;

test("createLocalWorktreeCollector runs on cycle 1 and interval cadence, bounds git status to 25 newest worktrees, and surfaces dirty/locked/prunable/stale first", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const reposRoot = path.resolve("/virtual/repos");
  const repoDir = path.join(reposRoot, "github.com", "acme", "mega");
  const existingPaths = new Set([path.join(repoDir, ".git")]);
  /** @type {Map<string, number>} */
  const mtimes = new Map();
  /** @type {string[]} */
  const porcelainLines = [];

  for (let i = 1; i <= 30; i += 1) {
    const wtPath = path.join(
      "/virtual/worktrees",
      `wt-${String(i).padStart(2, "0")}`,
    );
    const isPrunable = i === 29;
    const isLocked = i === 28;
    const isStale = i <= 5;
    if (!isPrunable) {
      existingPaths.add(wtPath);
      mtimes.set(wtPath, isStale ? now - 10 * MS_PER_DAY : now - i * 1000);
    }
    porcelainLines.push(
      `worktree ${wtPath}`,
      `HEAD ${"a".repeat(40)}`,
      `branch refs/heads/feat/wt-${i}`,
      ...(isLocked ? ["locked"] : []),
      ...(isPrunable
        ? ["prunable gitdir file points to non-existent location"]
        : []),
      "",
    );
  }
  const porcelainText = porcelainLines.join("\n");

  let worktreeListCalls = 0;
  /** @type {string[]} */
  const statusCheckedPaths = [];
  const collector = createLocalWorktreeCollector({
    reposRoot,
    staleDays: 7,
    auditIntervalCycles: 5,
    nowMs: () => now,
    pathExists: (p) => existingPaths.has(p),
    getMtimeMs: (p) => mtimes.get(p) ?? null,
    runGit: (cwd, args) => {
      if (args[0] === "worktree") {
        worktreeListCalls += 1;
        return porcelainText;
      }
      if (args[0] === "status") {
        statusCheckedPaths.push(cwd);
        return cwd.endsWith("wt-10") ? " M src/app.ts\n" : "";
      }
      return "";
    },
  });

  const targets = [{ owner: "acme", repo: "mega" }];
  const r1 = collector.auditIfDue({
    targets,
    cycleCount: 1,
    observedAt: "2026-12-05T12:00:00Z",
  });
  assert.ok(r1 !== null);
  assert.equal(r1.readOnly, true);
  assert.equal(r1.totalWorktrees, 30);
  assert.equal(r1.dirtyCount, 1);
  assert.equal(r1.lockedCount, 1);
  assert.equal(r1.staleCount, 6);
  assert.equal(statusCheckedPaths.length, 25);
  assert.equal(worktreeListCalls, 1);

  assert.ok(r1.entries[0]?.path.endsWith("wt-10"));
  assert.equal(r1.entries[0]?.dirty, true);
  assert.ok(r1.entries[1]?.path.endsWith("wt-28"));
  assert.equal(r1.entries[1]?.locked, true);
  assert.ok(r1.entries[2]?.path.endsWith("wt-29"));
  assert.ok(
    r1.entries[2]?.reasons.some((reason) => reason.includes("prunable")),
  );

  for (const cycleCount of [2, 3, 4, 5]) {
    const cached = collector.auditIfDue({
      targets,
      cycleCount,
      observedAt: "2026-12-05T12:01:00Z",
    });
    assert.equal(cached, r1);
  }
  assert.equal(worktreeListCalls, 1);

  const r6 = collector.auditIfDue({
    targets,
    cycleCount: 6,
    observedAt: "2026-12-05T12:05:00Z",
  });
  assert.ok(r6 !== null);
  assert.equal(worktreeListCalls, 2);
});

test("resolveLocalRepoCloneDir discovers ghq layout and refuses path traversal", () => {
  const root = "/tmp/ghq-root";
  const expected = path.join(root, "github.com", "acme", "demo");
  const found = resolveLocalRepoCloneDir(
    root,
    { owner: "acme", repo: "demo" },
    (p) => p === path.join(expected, ".git"),
  );
  assert.equal(found, expected);
  assert.equal(
    resolveLocalRepoCloneDir(
      root,
      { owner: "../evil", repo: "demo" },
      () => true,
    ),
    null,
  );
});

test("createMonitorDaemon wires live read-only local worktrees into MonitorDaemonState", async () => {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "automation-console-wt-live-"),
  );
  try {
    const repoDir = path.join(dir, "github.com", "acme", "local-svc");
    mkdirSync(repoDir, { recursive: true });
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
    writeFileSync(path.join(repoDir, "README.md"), "# local\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
    writeFileSync(path.join(repoDir, "untracked.txt"), "dirty\n");

    const daemon = createMonitorDaemon({
      repos: [{ owner: "acme", repo: "local-svc" }],
      reposRoot: dir,
      token: null,
      fetchRepo: async (target, observedAt) => ({
        owner: target.owner,
        repo: target.repo,
        observedAt,
        prs: [],
      }),
    });
    const state = await daemon.runCycle();
    assert.ok(state.worktrees !== null);
    assert.equal(state.worktrees.readOnly, true);
    assert.equal(state.worktrees.totalWorktrees, 1);
    assert.equal(state.worktrees.dirtyCount, 1);
    daemon.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
