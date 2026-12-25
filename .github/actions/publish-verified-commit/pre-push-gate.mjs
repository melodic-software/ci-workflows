import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { runPrePushVerificationGate } from "#automation-core/capabilities/pull-request-unblocking";

const MAX_GATE_OUTPUT_BYTES = 4 * 1024 * 1024;

function hasBinaryOnPath(binary, cwd) {
  const probe = spawnSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "--", binary], {
    cwd,
    stdio: "ignore",
  });
  return probe.status === 0;
}

function hasCommentLintRuntime(cwd) {
  const probe = spawnSync("python3", ["-c", "import pygments"], {
    cwd,
    stdio: "ignore",
  });
  return probe.status === 0;
}

function readStagedTreeHash(cwd) {
  try {
    return execFileSync("git", ["write-tree"], {
      cwd,
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

export function findPrePushGateRejection({
  cwd,
  prePushCommand = "",
  standardsDir = "",
  timeoutMs,
  baseEnv = process.env,
}) {
  const outcome = runPrePushVerificationGate({
    cwd,
    prePrCommand: prePushCommand,
    standardsDir,
    timeoutMs,
    baseEnv,
    availability: {
      fileExists: (filePath) => fs.existsSync(filePath),
      joinPath: (...segments) => path.join(...segments),
      hasCommand: (binary) => hasBinaryOnPath(binary, cwd),
      hasCommentLintRuntime: () => hasCommentLintRuntime(cwd),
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
          errorMessage: res.error && res.error.code !== "ETIMEDOUT" ? res.error.message : undefined,
        };
      },
      readStagedTreeHash,
    },
  });
  return outcome.ok ? "" : outcome.rejectedReason || "pre-push verification gate failed";
}
