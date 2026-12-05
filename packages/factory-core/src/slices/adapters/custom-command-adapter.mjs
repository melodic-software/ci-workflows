/**
 * CustomCommandAdapter: thin Tier-3 `AgentAdapter` executing an explicit argv array
 * with `shell: false`, prompt piping over `stdin`, and bwrap/external sandbox enforcement
 * composed through `createStandardAgentAdapter`.
 */

import { createStandardAgentAdapter } from "./pipeline.ts";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("./pipeline-types.ts").StandardAdapterOptions} StandardAdapterOptions */

export const CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV = "CUSTOM_AGENT_TOKEN";

/**
 * Create a CustomCommandAdapter backed by an explicit `[binary, ...args]` vector.
 * @param {StandardAdapterOptions & { readonly command: readonly string[] }} options
 * @returns {AgentAdapter}
 */
export function createCustomCommandAdapter(options) {
  const { command } = options;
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

  return createStandardAgentAdapter(
    {
      providerId: "custom-command",
      providerLabel: "custom command",
      defaultBinary: binary,
      outDirPrefix: "factory-custom-out-",
      requireExternalSandbox: false,
      fixedArgs,
      buildArgs: () => fixedArgs,
      prepareEnvironment(request, traceparent) {
        const credEnvVar =
          request.credential.envVar || CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV;
        return {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            TRACEPARENT: traceparent,
            FACTORY_MODEL: request.model,
            FACTORY_MAX_TURNS: String(request.maxTurns),
            ...(request.jsonSchemaPath
              ? { FACTORY_JSON_SCHEMA_PATH: request.jsonSchemaPath }
              : {}),
            [credEnvVar]: request.credential.value,
          },
        };
      },
    },
    { ...options, binary },
  );
}
