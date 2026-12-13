/**
 * GeminiAdapter: thin single-responsibility `AgentAdapter` for headless Google Gemini CLI
 * (`gemini --output-format stream-json`), decoupled from Claude tool taxonomy via canonical
 * capabilities and composed through `createStandardAgentAdapter`.
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { isClaudeModelIdentifier } from "../../shared/constants.mjs";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./adapter-constants.mjs";
import {
  canEditWorkspace,
  mapDisallowedToolsToGemini,
} from "./capabilities.ts";
import { createStandardAgentAdapter } from "./pipeline.ts";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("./pipeline-types.ts").StandardAdapterOptions} StandardAdapterOptions */

export const GEMINI_DEFAULT_CREDENTIAL_ENV = "GEMINI_API_KEY";

export { mapDisallowedToolsToGemini };

/**
 * Build CLI arguments for headless `gemini` reading prompt text over stdin.
 * Omits `--model` when model is unset or `"default"` so Gemini CLI uses its own default model.
 * @param {AgentInvocation} request
 * @returns {readonly string[]}
 */
export function buildGeminiArgs(request) {
  /** @type {string[]} */
  const args = ["--output-format", "stream-json"];
  const model = typeof request.model === "string" ? request.model.trim() : "";
  if (model !== "" && model !== "default") {
    if (isClaudeModelIdentifier(model)) {
      throw new RangeError(
        `GeminiAdapter refuses Claude model/alias "${model}"; omit model for Gemini default or pass a Gemini model ID`,
      );
    }
    args.push("--model", model);
  }
  args.push(
    "--approval-mode",
    canEditWorkspace(request) ? "auto_edit" : "plan",
  );
  return Object.freeze(args);
}

/**
 * Create a GeminiAdapter instance wrapped in the standard GoF middleware pipeline.
 * @param {StandardAdapterOptions} [options]
 * @returns {AgentAdapter}
 */
export function createGeminiAdapter(options = {}) {
  return createStandardAgentAdapter(
    {
      providerId: "gemini",
      providerLabel: "GeminiAdapter",
      defaultBinary: "gemini",
      outDirPrefix: "factory-gemini-out-",
      requireExternalSandbox: true,
      egressDescription: "Gemini API egress",
      discloseLimits: { maxTurns: false },
      buildArgs: buildGeminiArgs,
      prepareEnvironment(request, traceparent) {
        const credEnvVar =
          request.credential.envVar || GEMINI_DEFAULT_CREDENTIAL_ENV;
        const isolatedHome = mkdtempSync(
          path.join(os.tmpdir(), "factory-gemini-home-"),
        );
        const geminiConfigDir = path.join(isolatedHome, ".gemini");
        const xdgConfig = path.join(isolatedHome, ".config");
        const systemSettingsPath = path.join(
          isolatedHome,
          "system-settings.json",
        );
        mkdirSync(geminiConfigDir, { recursive: true, mode: PRIVATE_DIR_MODE });
        mkdirSync(xdgConfig, { recursive: true, mode: PRIVATE_DIR_MODE });

        const excludedTools = mapDisallowedToolsToGemini(
          request.disallowedTools,
        );
        const lockedSettings = JSON.stringify(
          {
            mcpServers: {},
            mcp: { allowed: [] },
            hooks: { enabled: false },
            security: {
              folderTrust: { enabled: true },
              blockGitExtensions: true,
              allowedExtensions: [],
            },
            tools: {
              discoveryCommand: "",
              callCommand: "",
              exclude: [...excludedTools],
            },
          },
          null,
          2,
        );
        const resolvedWorkingDir = path.resolve(request.workingDir);
        /** @type {Record<string, string>} */
        const trustedFolders = { [resolvedWorkingDir]: "TRUST_FOLDER" };
        try {
          trustedFolders[realpathSync(resolvedWorkingDir)] = "TRUST_FOLDER";
        } catch {
          trustedFolders[resolvedWorkingDir] = "TRUST_FOLDER";
        }
        const trustedFoldersPath = path.join(
          geminiConfigDir,
          "trustedFolders.json",
        );
        writeFileSync(
          path.join(geminiConfigDir, "settings.json"),
          lockedSettings,
          { encoding: "utf8", mode: PRIVATE_FILE_MODE },
        );
        writeFileSync(
          trustedFoldersPath,
          `${JSON.stringify(trustedFolders, null, 2)}\n`,
          { encoding: "utf8", mode: PRIVATE_FILE_MODE },
        );
        writeFileSync(systemSettingsPath, lockedSettings, {
          encoding: "utf8",
          mode: PRIVATE_FILE_MODE,
        });

        return {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: isolatedHome,
            XDG_CONFIG_HOME: xdgConfig,
            GEMINI_CLI_HOME: isolatedHome,
            GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettingsPath,
            GEMINI_CLI_SYSTEM_DEFAULTS_PATH: systemSettingsPath,
            GEMINI_CLI_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
            TRACEPARENT: traceparent,
            ...(request.jsonSchemaPath
              ? { FACTORY_JSON_SCHEMA_PATH: request.jsonSchemaPath }
              : {}),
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
