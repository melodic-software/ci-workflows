/**
 * CodexAdapter: thin single-responsibility `AgentAdapter` for headless OpenAI Codex CLI
 * (`codex exec --json`), decoupled from Claude tool taxonomy via canonical capabilities
 * and composed through `createStandardAgentAdapter`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { isClaudeModelIdentifier } from "../../shared/constants.mjs";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./adapter-constants.mjs";
import { canEditWorkspace, canUseWeb } from "./capabilities.ts";
import { createStandardAgentAdapter } from "./pipeline.ts";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("./pipeline-types.ts").StandardAdapterOptions} StandardAdapterOptions */

export const CODEX_DEFAULT_CREDENTIAL_ENV = "OPENAI_API_KEY";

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
    if (isClaudeModelIdentifier(model)) {
      throw new RangeError(
        `CodexAdapter refuses Claude model/alias "${model}"; omit model for Codex default or pass an OpenAI/Codex model ID`,
      );
    }
    args.push("--model", model);
  }
  args.push("-c", 'approval_policy="never"');
  args.push(
    "--sandbox",
    canEditWorkspace(request) ? "workspace-write" : "read-only",
  );
  if (request.jsonSchemaPath) {
    args.push("--output-schema", request.jsonSchemaPath);
  }
  args.push("-");
  return Object.freeze(args);
}

/**
 * Create a CodexAdapter instance wrapped in the standard GoF middleware pipeline.
 * @param {StandardAdapterOptions} [options]
 * @returns {AgentAdapter}
 */
export function createCodexAdapter(options = {}) {
  return createStandardAgentAdapter(
    {
      providerId: "codex",
      providerLabel: "CodexAdapter",
      defaultBinary: "codex",
      outDirPrefix: "factory-codex-out-",
      requireExternalSandbox: true,
      egressDescription: "OpenAI API egress",
      discloseLimits: { maxTurns: false },
      buildArgs: buildCodexArgs,
      prepareEnvironment(request, traceparent) {
        const credEnvVar =
          request.credential.envVar || CODEX_DEFAULT_CREDENTIAL_ENV;
        const isolatedHome = mkdtempSync(
          path.join(os.tmpdir(), "factory-codex-home-"),
        );
        const codexHome = path.join(isolatedHome, ".codex");
        const xdgConfig = path.join(isolatedHome, ".config");
        mkdirSync(codexHome, { recursive: true, mode: PRIVATE_DIR_MODE });
        mkdirSync(xdgConfig, { recursive: true, mode: PRIVATE_DIR_MODE });

        const sandboxModeValue = canEditWorkspace(request)
          ? "workspace-write"
          : "read-only";
        const allowWebSearch = canUseWeb(request);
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

        return {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: isolatedHome,
            XDG_CONFIG_HOME: xdgConfig,
            CODEX_HOME: codexHome,
            TRACEPARENT: traceparent,
            [credEnvVar]: request.credential.value,
          },
          cleanup() {
            rmSync(isolatedHome, { recursive: true, force: true });
          },
        };
      },
    },
    options,
  );
}
