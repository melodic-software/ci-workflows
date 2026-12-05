/**
 * CodexAdapter: concrete `AgentAdapter` for headless OpenAI Codex CLI (`codex exec --json`).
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
  ADAPTER_ERROR_CODES,
  ADAPTER_OUTPUT_FILES,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from "./adapter-constants.mjs";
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

export const CODEX_DEFAULT_CREDENTIAL_ENV = "OPENAI_API_KEY";

/**
 * Determine whether workspace edits are permitted after applying `permissionMode` and `disallowedTools`.
 * Never grants `workspace-write` when `Edit` and `Write` are disallowed (for example `spec-verify` with `Bash` only).
 * @param {AgentInvocation} request
 * @returns {boolean}
 */
function canCodexEditWorkspace(request) {
  if (request.permissionMode === "plan") return false;
  const disallowed = new Set(request.disallowedTools ?? []);
  return request.allowedTools.some(
    (tool) => !disallowed.has(tool) && /^(?:Edit|Write)$/u.test(tool),
  );
}

/**
 * Build CLI arguments for headless `codex exec --json` reading the prompt from stdin (`-`).
 * Omits `--model` when model is unset or `"default"` so Codex uses its own default model.
 * @param {AgentInvocation} request
 * @returns {readonly string[]}
 */
export function buildCodexArgs(request) {
  /** @type {string[]} */
  const args = ["exec", "--json"];
  const model = typeof request.model === "string" ? request.model.trim() : "";
  if (model !== "" && model !== "default") {
    args.push("--model", model);
  }
  args.push("-c", 'approval_policy="never"');
  const canEdit = canCodexEditWorkspace(request);
  args.push("--sandbox", canEdit ? "workspace-write" : "read-only");
  if (request.jsonSchemaPath) {
    args.push("--output-schema", request.jsonSchemaPath);
  }
  args.push("-");
  return Object.freeze(args);
}

/**
 * Ensure `CodexAdapter` runs under an explicit external sandbox/firewall (`mode: "external"`).
 * @param {SandboxPolicy} policy
 */
function assertCodexExternalSandbox(policy) {
  const mode = policy.mode ?? "bwrap";
  if (mode !== "external") {
    throw new SecurityGuardError(
      "codex-requires-external-sandbox",
      `CodexAdapter requires sandbox.mode === "external" (got "${String(mode)}"): offline bwrap (--unshare-net) blocks OpenAI API egress`,
    );
  }
}

/**
 * Create a CodexAdapter instance for OpenAI Codex CLI (`codex exec --json`).
 * @param {{ readonly binary?: string; readonly runProcess?: ProcessRunner; readonly hasBwrap?: () => boolean }} [options]
 * @returns {AgentAdapter}
 */
export function createCodexAdapter(options = {}) {
  const binary = options.binary ?? "codex";
  const runProcess = options.runProcess ?? runChildProcess;
  const sandboxOptions =
    options.hasBwrap === undefined ? {} : { hasBwrap: options.hasBwrap };

  return Object.freeze({
    providerId: "codex",

    /** @param {SandboxPolicy} policy @returns {Promise<SandboxResult>} */
    async prepareSandbox(policy) {
      try {
        assertCodexExternalSandbox(policy);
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
      const rawArgs = buildCodexArgs(request);
      let wrapped;
      try {
        assertCodexExternalSandbox(request.sandbox);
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
        request.credential.envVar || CODEX_DEFAULT_CREDENTIAL_ENV;
      const isolatedHome = mkdtempSync(
        path.join(os.tmpdir(), "factory-codex-home-"),
      );
      const codexHome = path.join(isolatedHome, ".codex");
      const xdgConfig = path.join(isolatedHome, ".config");
      mkdirSync(codexHome, { recursive: true, mode: PRIVATE_DIR_MODE });
      mkdirSync(xdgConfig, { recursive: true, mode: PRIVATE_DIR_MODE });
      const disallowedSet = new Set(request.disallowedTools ?? []);
      const allowWebSearch =
        !disallowedSet.has("WebSearch") &&
        !disallowedSet.has("WebFetch") &&
        request.allowedTools.some((t) => /^(?:WebSearch|WebFetch)$/u.test(t));
      const sandboxModeValue = canCodexEditWorkspace(request)
        ? "workspace-write"
        : "read-only";
      writeFileSync(
        path.join(codexHome, "config.toml"),
        [
          'approval_policy = "never"',
          `sandbox_mode = "${sandboxModeValue}"`,
          `web_search_request = ${String(allowWebSearch)}`,
          "",
          "[mcp_servers]",
          "",
        ].join("\n"),
        { encoding: "utf8", mode: PRIVATE_FILE_MODE },
      );
      /** @type {Record<string, string>} */
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: isolatedHome,
        XDG_CONFIG_HOME: xdgConfig,
        CODEX_HOME: codexHome,
        TRACEPARENT: request.traceparent,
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
          code: ADAPTER_ERROR_CODES.INFRA,
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
      } finally {
        rmSync(isolatedHome, { recursive: true, force: true });
      }

      const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-codex-out-"));
      const scrubbedStdout = scrubCredentials(proc.stdout, [
        request.credential.value,
      ]);
      const transcriptPath = writeIsolatedOutputFile(
        ADAPTER_OUTPUT_FILES.TRANSCRIPT,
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
          code: ADAPTER_ERROR_CODES.OTHER,
          message:
            scrubbedStderr || `codex exited with code ${String(proc.exitCode)}`,
          retryable: false,
        });
      }

      /** @type {string | undefined} */
      let structuredOutputPath;
      if (parsed.structuredOutput !== undefined) {
        structuredOutputPath = writeIsolatedOutputFile(
          ADAPTER_OUTPUT_FILES.STRUCTURED_OUTPUT,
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
