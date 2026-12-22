/**
 * Step 5 middleware: validates read-only workspace invariants and exports git diff patches
 * for write-capable stages cleanly inside `outputDir`.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { writeIsolatedOutputFile } from "../security.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

const execFileAsync = promisify(execFile);

async function defaultGitExecutor(
  args: readonly string[],
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  try {
    const result = await execFileAsync("git", [...args], {
      cwd,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      shell: false,
      encoding: "utf8",
    });
    return { exitCode: 0, stdout: result.stdout };
  } catch {
    return { exitCode: 1, stdout: "" };
  }
}

function isAutomationContextPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
  return (
    normalized === ".automation-context" ||
    normalized.startsWith(".automation-context/")
  );
}

const UNTRACKED = "??";

/** Maps each changed path to its two-letter `git status --porcelain` code. */
function parsePorcelainPaths(statusOutput: string): Map<string, string> {
  const paths = new Map<string, string>();
  for (const line of statusOutput.split(/\r?\n/u)) {
    if (line.length > 3) {
      const entry = line.slice(3).trim();
      if (!isAutomationContextPath(entry)) {
        paths.set(entry, line.slice(0, 2));
      }
    }
  }
  return paths;
}

/** Fails a read-only stage on a tracked change; an untracked leftover is only a problem report. */
function recordReadOnlyChanges(
  ctx: ExecutionContext,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): void {
  const changed = [...after].filter(([entry]) => !before.has(entry));
  const list = (untracked: boolean) =>
    changed
      .filter(([, code]) => (code === UNTRACKED) === untracked)
      .map(([entry]) => entry)
      .join(", ");
  const tracked = list(false);
  const untracked = list(true);
  if (tracked !== "") {
    ctx.workspaceViolations.push(
      `Read-only stage modified workspace paths: ${tracked}`,
    );
  }
  if (untracked !== "") {
    ctx.extraProblems.push(
      `Read-only stage left untracked files: ${untracked}`,
    );
  }
}

export const withWorkspacePatchValidator: ExecutionMiddleware = async (
  ctx,
  next,
) => {
  const workingDir = ctx.invocation.workingDir;
  const runGit = ctx.gitExecutor ?? defaultGitExecutor;
  const hasGitRepo =
    fs.existsSync(path.join(workingDir, ".git")) ||
    ctx.gitExecutor !== undefined;
  const canMutateFiles = ctx.allowedEffects.some(
    (effect) => effect === "branch-push" || effect === "pull-request-write",
  );

  let preStatus = new Map<string, string>();
  if (hasGitRepo) {
    const pre = await runGit(["status", "--porcelain"], workingDir);
    if (pre.exitCode === 0) {
      preStatus = parsePorcelainPaths(pre.stdout);
    }
  }

  await next();

  if (!hasGitRepo) {
    return;
  }

  const post = await runGit(["status", "--porcelain"], workingDir);
  if (post.exitCode !== 0) {
    return;
  }
  const postPaths = parsePorcelainPaths(post.stdout);

  if (!canMutateFiles) {
    recordReadOnlyChanges(ctx, preStatus, postPaths);
    return;
  }

  if (ctx.exportPatchOnSuccess !== false && postPaths.size > 0) {
    const diffRes = await runGit(["diff", "HEAD"], workingDir);
    if (diffRes.exitCode === 0 && diffRes.stdout.trim() !== "") {
      ctx.patchPath = writeIsolatedOutputFile(
        ctx.outputDir,
        path.join(ctx.outputDir, "changes.patch"),
        diffRes.stdout,
        0o600,
      );
    }
  }
};
