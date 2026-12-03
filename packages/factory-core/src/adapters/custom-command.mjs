/**
 * CustomCommandAdapter: generic Tier-3 `AgentAdapter` executing an explicit argv array
 * with `shell: false` and prompt piping over `stdin` (zero shell injection, zero argv overflow).
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok } from "../ir/result.mjs";
import { buildSandboxCommand } from "./sandbox.mjs";
import { scrubCredentials, writeIsolatedOutputFile } from "./security.mjs";
import { parseAgentStream } from "./stream-parser.mjs";

/** @typedef {import("../types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("../types.js").AgentOutcome} AgentOutcome */
/** @typedef {import("../types.js").Result<AgentOutcome>} InvokeResult */
/** @typedef {import("../types.js").Result<void>} SandboxResult */
/** @typedef {import("../types.js").SandboxPolicy} SandboxPolicy */
/** @typedef {import("../types.js").ProcessRunner} ProcessRunner */

/** @type {ProcessRunner} */
function defaultSpawnRunner(command, args, { cwd, env, stdinText }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      env: { ...env },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin.end(stdinText, "utf8");
  });
}

/**
 * Create a CustomCommandAdapter backed by an explicit `[binary, ...args]` vector.
 * @param {{ readonly command: readonly string[]; readonly runProcess?: ProcessRunner; readonly hasBwrap?: () => boolean }} options
 * @returns {AgentAdapter}
 */
export function createCustomCommandAdapter(options) {
  const { command, runProcess = defaultSpawnRunner } = options;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== "string" || part.trim() === "")
  ) {
    throw new TypeError(
      "CustomCommandAdapter requires a non-empty string[] command",
    );
  }
  const binary = /** @type {string} */ (command[0]);
  const fixedArgs = Object.freeze(command.slice(1));
  const sandboxOptions =
    options.hasBwrap === undefined ? {} : { hasBwrap: options.hasBwrap };

  return Object.freeze({
    providerId: "custom-command",

    /** @param {SandboxPolicy} policy @returns {Promise<SandboxResult>} */
    async prepareSandbox(policy) {
      try {
        buildSandboxCommand(policy, binary, fixedArgs, sandboxOptions);
        return ok(undefined);
      } catch (error) {
        return err({
          code: "policy-denied",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        });
      }
    },

    /** @param {AgentInvocation} request @returns {Promise<InvokeResult>} */
    async invoke(request) {
      let wrapped;
      try {
        wrapped = buildSandboxCommand(
          request.sandbox,
          binary,
          fixedArgs,
          sandboxOptions,
        );
      } catch (error) {
        return err({
          code: "policy-denied",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        });
      }

      const promptText = readFileSync(request.promptPath, "utf8");
      /** @type {Record<string, string>} */
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TRACEPARENT: request.traceparent,
        FACTORY_MODEL: request.model,
        FACTORY_MAX_TURNS: String(request.maxTurns),
        [request.credential.envVar]: request.credential.value,
      };

      let proc;
      try {
        proc = await runProcess(wrapped.command, wrapped.args, {
          cwd: request.workingDir,
          env,
          stdinText: promptText,
        });
      } catch (error) {
        return err({
          code: "infra",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
      }

      const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-custom-out-"));
      const scrubbedStdout = scrubCredentials(proc.stdout, [
        request.credential.value,
      ]);
      const transcriptPath = writeIsolatedOutputFile(
        "transcript.jsonl",
        scrubbedStdout,
        outDir,
      );

      const parsed = parseAgentStream(scrubbedStdout);
      if (parsed.streamError) {
        return err({
          code: parsed.streamError.code,
          message: parsed.streamError.message,
          retryable: parsed.streamError.retryable,
        });
      }
      if (proc.exitCode !== 0) {
        const scrubbedStderr = scrubCredentials(proc.stderr, [
          request.credential.value,
        ]).trim();
        return err({
          code: "other",
          message:
            scrubbedStderr ||
            `custom command exited with code ${String(proc.exitCode)}`,
          retryable: false,
        });
      }

      return ok(
        Object.freeze({
          transcriptPath,
          usage: parsed.usage,
          turnsUsed: parsed.turnsUsed,
        }),
      );
    },
  });
}
