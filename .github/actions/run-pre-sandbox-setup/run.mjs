#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  AGENT_SETUP_DIR,
  buildPreSandboxSetupEnv,
  normalizeStageKey,
  PRE_SANDBOX_ALLOWED_STAGES,
} from "#automation-core/config";

import { readSetupScript } from "./setup-script.ts";
import { readShellPath } from "./shell-path.ts";
import { withTrustedCheckout } from "./trusted-checkout.ts";

export const DEFAULT_PRE_SANDBOX_TIMEOUT_MS = 300_000;
const MIN_PRE_SANDBOX_TIMEOUT_MS = 1_000;
const MAX_PRE_SANDBOX_TIMEOUT_MS = 540_000;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

function normalizeTimeoutMs(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PRE_SANDBOX_TIMEOUT_MS;
  }
  return Math.min(
    MAX_PRE_SANDBOX_TIMEOUT_MS,
    Math.max(MIN_PRE_SANDBOX_TIMEOUT_MS, Math.trunc(raw)),
  );
}

function assertPermittedStage(stage, trustedPromptsOnly) {
  if (String(trustedPromptsOnly).trim().toLowerCase() !== "true") {
    throw new Error("setup.preSandboxCommand requires trusted-prompts-only=true");
  }
  const canonicalStage = normalizeStageKey(String(stage ?? ""));
  if (!PRE_SANDBOX_ALLOWED_STAGES.has(canonicalStage)) {
    throw new Error(
      `setup.preSandboxCommand is not permitted on stage "${canonicalStage || "(empty)"}"; allowed stages: ${[...PRE_SANDBOX_ALLOWED_STAGES].join(", ")}`,
    );
  }
}

function parseExpectedSha256(raw) {
  const expected = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!SHA256_HEX_PATTERN.test(expected)) {
    throw new Error(
      "setup.preSandboxCommand requires a 64-hex trusted default-branch expectedSha256 digest",
    );
  }
  return expected;
}

function readPinnedScript(cwd, rawCommand, expectedSha256) {
  const script = readSetupScript(cwd, rawCommand);
  if (script.sha256 !== expectedSha256) {
    throw new Error(
      `setup.preSandboxCommand script digest mismatch for ${script.command.scriptRelPath}: refusing modified or untrusted script`,
    );
  }
  return script;
}

function executeScript({ command, file }, { cwd, env, timeoutMs, rawCommand }) {
  const [execBin, ...execArgs] = [command.launcher, file, ...command.args].filter(
    (token) => token !== null,
  );
  const result = spawnSync(execBin, execArgs, {
    cwd,
    env,
    shell: false,
    timeout: timeoutMs,
    stdio: "inherit",
  });
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(
        `setup.preSandboxCommand timed out after ${String(timeoutMs)}ms: ${rawCommand}`,
      );
    }
    throw new Error(`setup.preSandboxCommand failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `setup.preSandboxCommand exited with status ${String(result.status ?? "signal")}: ${rawCommand}`,
    );
  }
}

export async function runPreSandboxSetup({
  cwd,
  command,
  expectedSha256,
  trustedRef,
  stage,
  trustedPromptsOnly = "true",
  setupDir,
  baseEnv = process.env,
  timeoutMs,
}) {
  const rawCommand = String(command ?? "");
  if (rawCommand === "") {
    return { executed: false, status: 0 };
  }
  assertPermittedStage(stage, trustedPromptsOnly);
  const pinnedSha256 = parseExpectedSha256(expectedSha256);
  const setupHome = path.join(setupDir, "home");
  const trusted = { checkout: cwd, trustedRef, home: baseEnv.HOME || os.homedir(), setupHome };
  return withTrustedCheckout(trusted, (gitEnv) => {
    const script = readPinnedScript(cwd, rawCommand, pinnedSha256);
    const pathFile = path.join(setupDir, "github-path");
    fs.writeFileSync(pathFile, "");
    executeScript(script, {
      cwd,
      env: {
        ...buildPreSandboxSetupEnv(baseEnv),
        ...gitEnv,
        GITHUB_PATH: pathFile,
        RUNNER_TEMP: setupHome,
      },
      timeoutMs: normalizeTimeoutMs(timeoutMs),
      rawCommand,
    });
    return {
      executed: true,
      status: 0,
      launcher: script.command.launcher,
      script: script.file,
      args: script.command.args,
      shellPath: readShellPath(pathFile, setupHome),
    };
  });
}

async function main() {
  const timeoutRaw = String(process.env.PRE_SANDBOX_TIMEOUT_MS ?? "").trim();
  const timeoutMs = /^\d+$/u.test(timeoutRaw) ? Number.parseInt(timeoutRaw, 10) : undefined;
  const { shellPath = "" } = await runPreSandboxSetup({
    cwd: process.cwd(),
    command: process.env.PRE_SANDBOX_COMMAND ?? "",
    expectedSha256: process.env.PRE_SANDBOX_SCRIPT_SHA256 ?? "",
    trustedRef: process.env.PRE_SANDBOX_TRUSTED_REF ?? "",
    stage: process.env.AUTOMATION_STAGE ?? "",
    trustedPromptsOnly: process.env.TRUSTED_PROMPTS_ONLY ?? "true",
    setupDir: path.join(process.env.RUNNER_TEMP, AGENT_SETUP_DIR),
    baseEnv: process.env,
    timeoutMs,
  });
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `shell-path=${shellPath}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
