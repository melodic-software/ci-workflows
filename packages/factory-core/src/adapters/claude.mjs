/**
 * ClaudeAdapter: concrete `AgentAdapter` for headless `claude -p`.
 * Pipes the prompt strictly over `stdin` (eliminating argv length / ENAMETOOLONG bugs),
 * enforces `.git` read-only control mounts, scrubs credentials, and detects stream-level errors.
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { err, ok } from "../ir/result.mjs";
import { protectGitMounts, scrubCredentials } from "./security.mjs";
import { parseAgentStream } from "./stream-parser.mjs";

/** @typedef {import("../types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("../types.js").AgentOutcome} AgentOutcome */
/** @typedef {import("../types.js").Result<AgentOutcome>} InvokeResult */
/** @typedef {import("../types.js").Result<void>} SandboxResult */
/** @typedef {import("../types.js").SandboxPolicy} SandboxPolicy */

/**
 * @typedef {(command: string, args: readonly string[], options: {
 *   readonly cwd: string;
 *   readonly env: Readonly<Record<string, string>>;
 *   readonly stdinText: string;
 * }) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>} ProcessRunner
 */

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
 * Create a ClaudeAdapter instance.
 * @param {{ readonly binary?: string; readonly runProcess?: ProcessRunner }} [options]
 * @returns {AgentAdapter}
 */
export function createClaudeAdapter(options = {}) {
  const binary = options.binary ?? "claude";
  const runProcess = options.runProcess ?? defaultSpawnRunner;

  return Object.freeze({
    providerId: "claude",

    /** @param {SandboxPolicy} policy @returns {Promise<SandboxResult>} */
    async prepareSandbox(policy) {
      try {
        protectGitMounts(policy.workspaceDir);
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
      const prep = await this.prepareSandbox(request.sandbox);
      if (!prep.ok) return prep;

      const promptText = readFileSync(request.promptPath, "utf8");
      const args = buildClaudeArgs(request);
      /** @type {Record<string, string>} */
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TRACEPARENT: request.traceparent,
        [request.credential.envVar]: request.credential.value,
      };

      let proc;
      try {
        proc = await runProcess(binary, args, {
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

      const transcriptPath = path.join(
        request.workingDir,
        ".factory-transcript.jsonl",
      );
      const scrubbedStdout = scrubCredentials(proc.stdout, [
        request.credential.value,
      ]);
      writeFileSync(transcriptPath, scrubbedStdout, "utf8");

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
        structuredOutputPath = path.join(
          request.workingDir,
          ".factory-structured-output.json",
        );
        writeFileSync(
          structuredOutputPath,
          scrubCredentials(JSON.stringify(parsed.structuredOutput, null, 2), [
            request.credential.value,
          ]),
          "utf8",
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
