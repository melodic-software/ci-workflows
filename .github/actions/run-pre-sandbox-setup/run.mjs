#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildPreSandboxSetupEnv,
  normalizeStageKey,
  PRE_SANDBOX_ALLOWED_STAGES,
  parsePreSandboxCommand,
} from "#automation-core/config";

export const DEFAULT_PRE_SANDBOX_TIMEOUT_MS = 300_000;
const MAX_PRE_SANDBOX_TIMEOUT_MS = 540_000;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

function normalizeTimeoutMs(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PRE_SANDBOX_TIMEOUT_MS;
  }
  return Math.min(MAX_PRE_SANDBOX_TIMEOUT_MS, Math.max(1000, Math.trunc(raw)));
}

function assertSafeSegment(targetPath, isLast, scriptRelPath) {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error(`setup.preSandboxCommand target does not exist: ${scriptRelPath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`setup.preSandboxCommand refuses symlink path segment: ${scriptRelPath}`);
  }
  if (isLast && !stat.isFile()) {
    throw new Error(`setup.preSandboxCommand target is not a regular file: ${scriptRelPath}`);
  }
  if (!isLast && !stat.isDirectory()) {
    throw new Error(`setup.preSandboxCommand parent is not a directory: ${scriptRelPath}`);
  }
}

function resolveSafeRepoScript(workspaceDir, scriptRelPath) {
  const realWorkspace = fs.realpathSync(workspaceDir);
  let current = realWorkspace;
  const segments = scriptRelPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`Invalid script path segment in setup.preSandboxCommand: ${scriptRelPath}`);
    }
    current = path.join(current, segment);
    assertSafeSegment(current, i === segments.length - 1, scriptRelPath);
  }
  const realTarget = fs.realpathSync(current);
  const rel = path.relative(realWorkspace, realTarget);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`setup.preSandboxCommand escapes workspace root: ${scriptRelPath}`);
  }
  return realTarget;
}

function validateAndResolveScript({ cwd, rawCommand, expectedSha256, stage, trustedPromptsOnly }) {
  if (String(trustedPromptsOnly).trim().toLowerCase() !== "true") {
    throw new Error("setup.preSandboxCommand requires trusted-prompts-only=true");
  }
  const canonicalStage = normalizeStageKey(String(stage ?? ""));
  if (!PRE_SANDBOX_ALLOWED_STAGES.has(canonicalStage)) {
    throw new Error(
      `setup.preSandboxCommand is not permitted on stage "${canonicalStage || "(empty)"}"; allowed stages: ${[...PRE_SANDBOX_ALLOWED_STAGES].join(", ")}`,
    );
  }
  const normalizedExpected = String(expectedSha256 ?? "")
    .trim()
    .toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalizedExpected)) {
    throw new Error(
      "setup.preSandboxCommand requires a 64-hex trusted default-branch expectedSha256 digest",
    );
  }
  const parsed = parsePreSandboxCommand(rawCommand);
  if (parsed === null) {
    throw new Error(
      "setup.preSandboxCommand failed validation (must invoke a repo-local script via bash, sh, node, or ./ without shell operators or path traversal)",
    );
  }
  const resolvedScript = resolveSafeRepoScript(cwd, parsed.scriptRelPath);
  const actualSha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(resolvedScript))
    .digest("hex");
  if (actualSha256 !== normalizedExpected) {
    throw new Error(
      `setup.preSandboxCommand script digest mismatch for ${parsed.scriptRelPath}: refusing modified or untrusted script`,
    );
  }
  return { parsed, resolvedScript };
}

export function runPreSandboxSetup({
  cwd,
  command,
  expectedSha256,
  stage,
  trustedPromptsOnly = "true",
  baseEnv = process.env,
  timeoutMs,
}) {
  const rawCommand = String(command ?? "");
  if (rawCommand === "") {
    return { executed: false, status: 0 };
  }
  const { parsed, resolvedScript } = validateAndResolveScript({
    cwd,
    rawCommand,
    expectedSha256,
    stage,
    trustedPromptsOnly,
  });
  const execBin = parsed.launcher ?? resolvedScript;
  const execArgs = parsed.launcher ? [resolvedScript, ...parsed.args] : [...parsed.args];
  const scrubbedEnv = buildPreSandboxSetupEnv(baseEnv);
  const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);

  const result = spawnSync(execBin, execArgs, {
    cwd,
    env: scrubbedEnv,
    shell: false,
    timeout: effectiveTimeoutMs,
    stdio: "inherit",
  });
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(
        `setup.preSandboxCommand timed out after ${String(effectiveTimeoutMs)}ms: ${rawCommand}`,
      );
    }
    throw new Error(`setup.preSandboxCommand failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `setup.preSandboxCommand exited with status ${String(result.status ?? "signal")}: ${rawCommand}`,
    );
  }
  return {
    executed: true,
    status: 0,
    launcher: parsed.launcher,
    script: resolvedScript,
    args: parsed.args,
  };
}

function main() {
  const timeoutRaw = String(process.env.PRE_SANDBOX_TIMEOUT_MS ?? "").trim();
  const timeoutMs = /^\d+$/u.test(timeoutRaw) ? Number.parseInt(timeoutRaw, 10) : undefined;
  runPreSandboxSetup({
    cwd: process.cwd(),
    command: process.env.PRE_SANDBOX_COMMAND ?? "",
    expectedSha256: process.env.PRE_SANDBOX_SCRIPT_SHA256 ?? "",
    stage: process.env.AUTOMATION_STAGE ?? "",
    trustedPromptsOnly: process.env.TRUSTED_PROMPTS_ONLY ?? "true",
    baseEnv: process.env,
    timeoutMs,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
