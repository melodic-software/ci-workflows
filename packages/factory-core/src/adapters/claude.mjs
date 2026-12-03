/**
 * ClaudeAdapter: concrete `AgentAdapter` for headless `claude -p`.
 * Pipes the prompt strictly over `stdin` (eliminating argv length / ENAMETOOLONG bugs),
 * requires `sandbox.mode === "external"` (outer container/runner firewall governs Anthropic
 * API egress because offline `bwrap --unshare-net` blocks API access), validates `.git` and
 * `readOnlyPaths` invariants, scrubs credentials, and detects stream-level errors.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok } from "../ir/result.mjs";
import { buildSandboxCommand } from "./sandbox.mjs";
import {
  SecurityGuardError,
  scrubCredentials,
  writeIsolatedOutputFile,
} from "./security.mjs";
import { parseAgentStream } from "./stream-parser.mjs";

/** @typedef {import("../types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("../types.js").AgentOutcome} AgentOutcome */
/** @typedef {import("../types.js").ProcessRunner} ProcessRunner */
/** @typedef {import("../types.js").Result<AgentOutcome>} InvokeResult */
/** @typedef {import("../types.js").Result<void>} SandboxResult */
/** @typedef {import("../types.js").SandboxPolicy} SandboxPolicy */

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
 * Build CLI arguments for `claude -p` without putting prompt text on argv.
 * @param {AgentInvocation} request
 * @returns {readonly string[]}
 */
export function buildClaudeArgs(request) {
  /** @type {string[]} */
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    request.model,
    "--max-turns",
    String(request.maxTurns),
    "--permission-mode",
    "dontAsk",
    "--strict-mcp-config",
  ];
  if (request.effort) {
    args.push("--effort", request.effort);
  }
  if (request.allowedTools.length > 0) {
    args.push("--allowedTools", request.allowedTools.join(","));
  }
  if (request.jsonSchemaPath) {
    const schemaText = readFileSync(request.jsonSchemaPath, "utf8");
    args.push("--json-schema", schemaText);
  }
  return Object.freeze(args);
}

/**
 * Ensure `ClaudeAdapter` runs only under an explicit external sandbox/firewall (`mode: "external"`).
 * Offline `bwrap --unshare-net` blocks Anthropic API egress and cannot filter hostnames.
 * @param {SandboxPolicy} policy
 */
function assertClaudeExternalSandbox(policy) {
  const mode = policy.mode ?? "bwrap";
  if (mode !== "external") {
    throw new SecurityGuardError(
      "claude-requires-external-sandbox",
      `ClaudeAdapter requires sandbox.mode === "external" (got "${String(mode)}"): offline bwrap (--unshare-net) blocks Anthropic API egress`,
    );
  }
}

/**
 * Create a ClaudeAdapter instance.
 * Requires `sandbox.mode === "external"` so an outer container/runner firewall governs API egress.
 * @param {{ readonly binary?: string; readonly runProcess?: ProcessRunner; readonly hasBwrap?: () => boolean }} [options]
 * @returns {AgentAdapter}
 */
export function createClaudeAdapter(options = {}) {
  const binary = options.binary ?? "claude";
  const runProcess = options.runProcess ?? defaultSpawnRunner;
  const sandboxOptions =
    options.hasBwrap === undefined ? {} : { hasBwrap: options.hasBwrap };

  return Object.freeze({
    providerId: "claude",

    /** @param {SandboxPolicy} policy @returns {Promise<SandboxResult>} */
    async prepareSandbox(policy) {
      try {
        assertClaudeExternalSandbox(policy);
        buildSandboxCommand(policy, binary, [], sandboxOptions);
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
      const promptText = readFileSync(request.promptPath, "utf8");
      const rawArgs = buildClaudeArgs(request);
      let wrapped;
      try {
        assertClaudeExternalSandbox(request.sandbox);
        wrapped = buildSandboxCommand(
          request.sandbox,
          binary,
          rawArgs,
          sandboxOptions,
        );
      } catch (error) {
        return err({
          code: "policy-denied",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        });
      }
      /** @type {Record<string, string>} */
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TRACEPARENT: request.traceparent,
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

      const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-claude-out-"));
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
            `claude exited with code ${String(proc.exitCode)}`,
          retryable: false,
        });
      }

      /** @type {string | undefined} */
      let structuredOutputPath;
      if (parsed.structuredOutput !== undefined) {
        structuredOutputPath = writeIsolatedOutputFile(
          "structured-output.json",
          scrubCredentials(JSON.stringify(parsed.structuredOutput, null, 2), [
            request.credential.value,
          ]),
          outDir,
        );
      }

      return ok(
        Object.freeze(
          structuredOutputPath === undefined
            ? {
                transcriptPath,
                usage: parsed.usage,
                turnsUsed: parsed.turnsUsed,
              }
            : {
                structuredOutputPath,
                transcriptPath,
                usage: parsed.usage,
                turnsUsed: parsed.turnsUsed,
              },
        ),
      );
    },
  });
}
