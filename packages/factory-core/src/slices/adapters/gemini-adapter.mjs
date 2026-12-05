/**
 * GeminiAdapter: concrete `AgentAdapter` for headless Gemini CLI (`gemini --output-format stream-json`).
 * Pipes the prompt strictly over `stdin`, requires `sandbox.mode === "external"` (outer
 * container/runner firewall governs API egress), scrubs credentials, and extracts structured output.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok } from "../../shared/result.mjs";
import {
  SecurityGuardError,
  scrubCredentials,
  writeIsolatedOutputFile,
} from "./adapter-security.mjs";
import { runChildProcess } from "./process-runner.mjs";
import { buildSandboxCommand } from "./sandbox-command.mjs";
import { parseAgentStream } from "./stream-parser.mjs";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("../../shared/types.js").AgentOutcome} AgentOutcome */
/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */
/** @typedef {import("../../shared/types.js").Result<AgentOutcome>} InvokeResult */
/** @typedef {import("../../shared/types.js").Result<void>} SandboxResult */
/** @typedef {import("../../shared/types.js").SandboxPolicy} SandboxPolicy */

export const GEMINI_DEFAULT_CREDENTIAL_ENV = "GEMINI_API_KEY";

/**
 * Determine whether edit/shell tools are permitted after applying `permissionMode` and `disallowedTools`.
 * @param {AgentInvocation} request
 * @returns {boolean}
 */
function canGeminiEditWorkspace(request) {
  if (request.permissionMode === "plan") return false;
  const disallowed = new Set(request.disallowedTools ?? []);
  return request.allowedTools.some(
    (tool) => !disallowed.has(tool) && /^(?:Edit|Write|Bash)$/u.test(tool),
  );
}

/**
 * Build CLI arguments for headless `gemini` reading prompt text over stdin.
 * @param {AgentInvocation} request
 * @returns {readonly string[]}
 */
export function buildGeminiArgs(request) {
  /** @type {string[]} */
  const args = ["--output-format", "stream-json", "--model", request.model];
  const canEdit = canGeminiEditWorkspace(request);
  args.push("--approval-mode", canEdit ? "auto_edit" : "plan");
  return Object.freeze(args);
}

/**
 * Ensure `GeminiAdapter` runs under an explicit external sandbox/firewall (`mode: "external"`).
 * @param {SandboxPolicy} policy
 */
function assertGeminiExternalSandbox(policy) {
  const mode = policy.mode ?? "bwrap";
  if (mode !== "external") {
    throw new SecurityGuardError(
      "gemini-requires-external-sandbox",
      `GeminiAdapter requires sandbox.mode === "external" (got "${String(mode)}"): offline bwrap (--unshare-net) blocks Gemini API egress`,
    );
  }
}

/**
 * Create a GeminiAdapter instance for Google Gemini CLI (`gemini --output-format stream-json`).
 * @param {{ readonly binary?: string; readonly runProcess?: ProcessRunner; readonly hasBwrap?: () => boolean }} [options]
 * @returns {AgentAdapter}
 */
export function createGeminiAdapter(options = {}) {
  const binary = options.binary ?? "gemini";
  const runProcess = options.runProcess ?? runChildProcess;
  const sandboxOptions =
    options.hasBwrap === undefined ? {} : { hasBwrap: options.hasBwrap };

  return Object.freeze({
    providerId: "gemini",

    /** @param {SandboxPolicy} policy @returns {Promise<SandboxResult>} */
    async prepareSandbox(policy) {
      try {
        assertGeminiExternalSandbox(policy);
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
      const rawArgs = buildGeminiArgs(request);
      let wrapped;
      try {
        assertGeminiExternalSandbox(request.sandbox);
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

      const credEnvVar =
        request.credential.envVar || GEMINI_DEFAULT_CREDENTIAL_ENV;
      const isolatedHome = mkdtempSync(
        path.join(os.tmpdir(), "factory-gemini-home-"),
      );
      const geminiConfigDir = path.join(isolatedHome, ".gemini");
      const xdgConfig = path.join(isolatedHome, ".config");
      mkdirSync(geminiConfigDir, { recursive: true, mode: 0o700 });
      mkdirSync(xdgConfig, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(geminiConfigDir, "settings.json"),
        JSON.stringify(
          {
            mcpServers: {},
            security: { folderTrust: { enabled: false } },
            tools: {
              exclude: [...(request.disallowedTools ?? [])],
            },
          },
          null,
          2,
        ),
        { encoding: "utf8", mode: 0o600 },
      );
      /** @type {Record<string, string>} */
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: isolatedHome,
        XDG_CONFIG_HOME: xdgConfig,
        GEMINI_CLI_HOME: isolatedHome,
        TRACEPARENT: request.traceparent,
        ...(request.jsonSchemaPath
          ? { FACTORY_JSON_SCHEMA_PATH: request.jsonSchemaPath }
          : {}),
        [credEnvVar]: request.credential.value,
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
      } finally {
        rmSync(isolatedHome, { recursive: true, force: true });
      }

      const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-gemini-out-"));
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
            `gemini exited with code ${String(proc.exitCode)}`,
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
