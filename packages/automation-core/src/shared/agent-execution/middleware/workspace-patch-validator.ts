/**
 * Step 5 middleware: validates read-only workspace invariants and exports git diff patches
 * for write-capable stages cleanly inside `outputDir`.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { writeIsolatedOutputFile } from "../security.ts";
import type { ExecutionMiddleware } from "./types.ts";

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

function parsePorcelainPaths(statusOutput: string): Set<string> {
  const paths = new Set<string>();
  for (const line of statusOutput.split(/\r?\n/u)) {
    if (line.length > 3) {
      const entry = line.slice(3).trim();
      if (!isAutomationContextPath(entry)) {
        paths.add(entry);
      }
    }
  }
  return paths;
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

  let preStatus = new Set<string>();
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
  const newDirtyPaths = [...postPaths].filter((entry) => !preStatus.has(entry));

  if (!canMutateFiles && newDirtyPaths.length > 0) {
    ctx.workspaceViolations.push(
      `Read-only stage modified workspace paths: ${newDirtyPaths.join(", ")}`,
    );
    return;
  }

  if (
    canMutateFiles &&
    ctx.exportPatchOnSuccess !== false &&
    postPaths.size > 0
  ) {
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
