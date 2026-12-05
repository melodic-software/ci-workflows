/**
 * CustomCommandAdapter: generic Tier-3 `AgentAdapter` executing an explicit argv array
 * with `shell: false` and prompt piping over `stdin` (zero shell injection, zero argv overflow).
 */

import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok } from "../../shared/result.mjs";
import {
  ADAPTER_ERROR_CODES,
  ADAPTER_OUTPUT_FILES,
} from "./adapter-constants.mjs";
import {
  scrubCredentials,
  writeIsolatedOutputFile,
} from "./adapter-security.mjs";
import { runChildProcess } from "./process-runner.mjs";
import { buildSandboxCommand } from "./sandbox-command.mjs";
import { parseAgentStream } from "./stream-parser.mjs";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("../../shared/types.js").AgentOutcome} AgentOutcome */
/** @typedef {import("../../shared/types.js").Result<AgentOutcome>} InvokeResult */
/** @typedef {import("../../shared/types.js").Result<void>} SandboxResult */
/** @typedef {import("../../shared/types.js").SandboxPolicy} SandboxPolicy */
/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */

export const CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV = "CUSTOM_AGENT_TOKEN";

/**
 * Create a CustomCommandAdapter backed by an explicit `[binary, ...args]` vector.
 * @param {{ readonly command: readonly string[]; readonly runProcess?: ProcessRunner; readonly hasBwrap?: () => boolean }} options
 * @returns {AgentAdapter}
 */
export function createCustomCommandAdapter(options) {
  const { command, runProcess = runChildProcess } = options;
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
      const credEnvVar =
        request.credential.envVar || CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV;
      /** @type {Record<string, string>} */
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TRACEPARENT: request.traceparent,
        FACTORY_MODEL: request.model,
        FACTORY_MAX_TURNS: String(request.maxTurns),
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
          code: ADAPTER_ERROR_CODES.INFRA,
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
      }

      const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-custom-out-"));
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
            scrubbedStderr ||
            `custom command exited with code ${String(proc.exitCode)}`,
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
