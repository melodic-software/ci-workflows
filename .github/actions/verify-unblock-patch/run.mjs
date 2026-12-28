#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildSanitizedGateEnv,
  runPrePushVerificationGate,
} from "#automation-core/capabilities/pull-request-unblocking";
import { SYMLINK_MODE } from "#automation-core/code-hosting";
import { writeGithubOutputs as writeCoreGithubOutputs } from "#automation-core/runtime";

const MAX_GATE_OUTPUT_BYTES = 4 * 1024 * 1024;
const GIT_SAFE_ENV = Object.freeze({ GIT_NO_REPLACE_OBJECTS: "1" });

const SAFE_GIT_ARGS = Object.freeze([
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
]);

function resetWorkingTree(cwd, sanitizedEnv) {
  const env = { ...sanitizedEnv, ...GIT_SAFE_ENV };
  spawnSync("git", [...SAFE_GIT_ARGS, "reset", "--hard", "HEAD"], {
    cwd,
    env,
    stdio: "ignore",
  });
  spawnSync("git", [...SAFE_GIT_ARGS, "clean", "-fd"], {
    cwd,
    env,
    stdio: "ignore",
  });
}

function resolveSafeProbeDir(standardsDir) {
  const trimmed = String(standardsDir || "").trim();
  if (trimmed !== "" && fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
    return trimmed;
  }
  return os.tmpdir();
}

function hasBinaryOnPath(binary, safeDir, sanitizedEnv) {
  const probe = spawnSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "--", binary], {
    cwd: safeDir,
    env: sanitizedEnv,
    stdio: "ignore",
  });
  return probe.status === 0;
}

function hasCommentLintRuntime(safeDir, sanitizedEnv) {
  const probe = spawnSync("python3", ["-I", "-c", "import pygments"], {
    cwd: safeDir,
    env: sanitizedEnv,
    stdio: "ignore",
  });
  return probe.status === 0;
}

function readStagedTreeHash(cwd, sanitizedEnv) {
  try {
    return execFileSync("git", ["write-tree"], {
      cwd,
      env: sanitizedEnv,
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

function hasWorktreeDiffFromIndex(cwd, sanitizedEnv) {
  const res = spawnSync("git", ["diff", "--quiet"], {
    cwd,
    env: sanitizedEnv,
    stdio: "ignore",
  });
  return res.status !== 0;
}

function applyPatchToCheckout(cwd, patchFile) {
  const gitEnv = { ...process.env, ...GIT_SAFE_ENV };
  const summaryRes = spawnSync("git", ["apply", "--summary", patchFile], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  });
  if (summaryRes.status !== 0) {
    return "patch failed git apply --summary";
  }
  if (new RegExp(`(^|[^0-9])${SYMLINK_MODE}([^0-9]|$)`, "u").test(summaryRes.stdout || "")) {
    return `patch contains symlink mode ${SYMLINK_MODE}`;
  }
  const checkRes = spawnSync("git", ["apply", "--check", patchFile], {
    cwd,
    env: gitEnv,
    stdio: "ignore",
  });
  if (checkRes.status !== 0) {
    return "patch failed git apply --check";
  }
  execFileSync("git", ["apply", patchFile], { cwd, env: gitEnv, stdio: "inherit" });
  execFileSync("git", ["add", "-A"], { cwd, env: gitEnv, stdio: "inherit" });
  return "";
}

export function verifyUnblockPatch({
  cwd,
  patchFile,
  prePushCommand = "",
  standardsDir = "",
  timeoutMs,
  baseEnv = process.env,
}) {
  const resolvedPatch = String(patchFile || "").trim();
  if (resolvedPatch === "" || !fs.existsSync(resolvedPatch)) {
    return { verified: false, patchSha256: "", rejectedReason: "missing patch file" };
  }
  const patchBytes = fs.readFileSync(resolvedPatch);
  if (patchBytes.length === 0) {
    return { verified: false, patchSha256: "", rejectedReason: "empty patch file" };
  }
  const patchSha256 = crypto.createHash("sha256").update(patchBytes).digest("hex");
  const sanitizedEnv = buildSanitizedGateEnv(baseEnv);
  const safeProbeDir = resolveSafeProbeDir(standardsDir);

  try {
    const applyError = applyPatchToCheckout(cwd, resolvedPatch);
    if (applyError) {
      return { verified: false, patchSha256: "", rejectedReason: applyError };
    }
    const outcome = runPrePushVerificationGate({
      cwd,
      prePrCommand: prePushCommand,
      standardsDir,
      timeoutMs,
      baseEnv,
      availability: {
        fileExists: (filePath) => fs.existsSync(filePath),
        joinPath: (...segments) => path.join(...segments),
        hasCommand: (binary) => hasBinaryOnPath(binary, safeProbeDir, sanitizedEnv),
        hasCommentLintRuntime: () => hasCommentLintRuntime(safeProbeDir, sanitizedEnv),
      },
      runner: {
        runCommand({ command, args, cwd: runCwd, env, timeoutMs: stepTimeoutMs }) {
          const res = spawnSync(command, [...args], {
            cwd: runCwd,
            env,
            encoding: "utf8",
            timeout: stepTimeoutMs,
            maxBuffer: MAX_GATE_OUTPUT_BYTES,
            stdio: ["ignore", "pipe", "pipe"],
          });
          return {
            status: res.status,
            timedOut: res.error?.code === "ETIMEDOUT",
            stdout: res.stdout ?? "",
            stderr: res.stderr ?? "",
            errorMessage:
              res.error && res.error.code !== "ETIMEDOUT" ? res.error.message : undefined,
          };
        },
        readStagedTreeHash: (runCwd) => readStagedTreeHash(runCwd, sanitizedEnv),
        hasWorktreeDiffFromIndex: (runCwd) => hasWorktreeDiffFromIndex(runCwd, sanitizedEnv),
      },
    });
    if (!outcome.ok) {
      return {
        verified: false,
        patchSha256: "",
        rejectedReason: outcome.rejectedReason || "pre-push verification gate failed",
      };
    }
    return {
      verified: true,
      patchSha256,
      rejectedReason: "",
      executedSteps: outcome.executedSteps,
      skippedReason: outcome.skippedReason ?? "",
    };
  } finally {
    resetWorkingTree(cwd, sanitizedEnv);
  }
}

function main() {
  const timeoutRaw = String(process.env.PRE_PUSH_TIMEOUT_MS || "").trim();
  const timeoutMs = /^\d+$/u.test(timeoutRaw) ? Number.parseInt(timeoutRaw, 10) : undefined;
  let result;
  try {
    result = verifyUnblockPatch({
      cwd: process.cwd(),
      patchFile: process.env.PATCH_FILE || "",
      prePushCommand: (process.env.PRE_PUSH_COMMAND || "").trim(),
      standardsDir: (process.env.STANDARDS_DIR || "").trim(),
      timeoutMs,
    });
  } catch (error) {
    result = {
      verified: false,
      patchSha256: "",
      rejectedReason: `pre-push verification error: ${error instanceof Error ? error.message : String(error)}`,
      executedSteps: [],
      skippedReason: "",
    };
  }
  let harnessProblemsJson = "";
  if (result.verified && Array.isArray(result.executedSteps) && result.executedSteps.length === 0) {
    const notice = result.skippedReason || "no pre-push verification command available";
    process.stdout.write(`::notice::verify-unblock-patch: ${notice}\n`);
    harnessProblemsJson = JSON.stringify([
      `[silent-degradation/verify-unblock-patch:silent] verify-unblock-patch skipped all checks: ${notice}`.slice(
        0,
        300,
      ),
    ]);
  }
  writeCoreGithubOutputs({
    verified: String(result.verified),
    "patch-sha256": result.patchSha256,
    "rejected-reason": String(result.rejectedReason).replace(/[\r\n]+/gu, " "),
    "harness-problems-json": harnessProblemsJson,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
