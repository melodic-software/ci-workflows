/**
 * ClaudeAdapter: thin single-responsibility `AgentAdapter` for headless `claude -p`.
 * Supports Console API keys (`ANTHROPIC_API_KEY` / `CLAUDE_API_KEY`) and OAuth tokens
 * (`CLAUDE_CODE_OAUTH_TOKEN` / `FALLBACK_CLAUDE_CODE_OAUTH_TOKEN`), delegating
 * tracing, external sandbox enforcement, scrubbing, stream parsing, and OTel to `createStandardAgentAdapter`.
 */

import { readFileSync } from "node:fs";

import { SecurityGuardError } from "./adapter-security.mjs";
import { mapToolsToClaude } from "./capabilities.ts";
import { createStandardAgentAdapter } from "./pipeline.ts";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentInvocation} AgentInvocation */
/** @typedef {import("./pipeline-types.ts").StandardAdapterOptions} StandardAdapterOptions */

export const CLAUDE_DEFAULT_CREDENTIAL_ENV = "ANTHROPIC_API_KEY";

const CLAUDE_CREDENTIAL_ENV_ALIASES = Object.freeze({
  CLAUDE_API_KEY: "ANTHROPIC_API_KEY",
  ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY",
  CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN",
  FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN",
});

/**
 * Resolve the Claude CLI environment variable name for a secret/env alias.
 * Maps `CLAUDE_API_KEY` -> `ANTHROPIC_API_KEY` and `FALLBACK_CLAUDE_CODE_OAUTH_TOKEN` -> `CLAUDE_CODE_OAUTH_TOKEN`.
 * @param {string | undefined} envVar
 * @returns {string}
 */
export function resolveClaudeCredentialEnvVar(envVar) {
  const trimmed = typeof envVar === "string" ? envVar.trim() : "";
  if (trimmed === "") return CLAUDE_DEFAULT_CREDENTIAL_ENV;
  if (Object.hasOwn(CLAUDE_CREDENTIAL_ENV_ALIASES, trimmed)) {
    return CLAUDE_CREDENTIAL_ENV_ALIASES[
      /** @type {keyof typeof CLAUDE_CREDENTIAL_ENV_ALIASES} */ (trimmed)
    ];
  }
  return trimmed;
}

const CLAUDE_SANDBOX_SETTINGS_JSON = JSON.stringify({
  sandbox: {
    enabled: true,
    allowUnsandboxedCommands: false,
    network: {
      allowedDomains: ["github.com", "api.github.com"],
    },
  },
});

/**
 * Build CLI arguments for `claude -p` without putting prompt text on argv,
 * matching `run-claude-cli` headless security flags (`--restricted`, `--permission-prompts none`,
 * `--no-session-persistence`, `--strict-mcp-config`, `mcp__*` disallow, and sandbox settings).
 * @param {AgentInvocation} request
 * @returns {readonly string[]}
 */
export function buildClaudeArgs(request) {
  const permissionMode = request.permissionMode ?? "dontAsk";
  if (permissionMode === "bypassPermissions") {
    throw new SecurityGuardError(
      "claude-bypass-permissions-forbidden",
      "ClaudeAdapter refuses permissionMode=bypassPermissions in unattended execution",
    );
  }
  /** @type {string[]} */
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--restricted",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
  ];
  const model = typeof request.model === "string" ? request.model.trim() : "";
  if (model !== "" && model !== "default") {
    args.push("--model", model);
  }
  args.push(
    "--max-turns",
    String(request.maxTurns),
    "--permission-mode",
    permissionMode,
    "--strict-mcp-config",
    "--settings",
    CLAUDE_SANDBOX_SETTINGS_JSON,
  );
  if (request.effort) {
    args.push("--effort", request.effort);
  }
  // --restricted removes Bash and WebFetch unless --tools names them.
  // https://code.claude.com/docs/en/cli-reference
  const tools = mapToolsToClaude(request.tools);
  if (tools.length > 0) {
    args.push("--tools", tools.join(","));
  }
  const allowedTools = mapToolsToClaude(request.allowedTools);
  if (allowedTools.length > 0) {
    args.push("--allowedTools", allowedTools.join(","));
  }
  const disallowedTools = [
    ...new Set([...mapToolsToClaude(request.disallowedTools), "mcp__*"]),
  ];
  args.push("--disallowedTools", disallowedTools.join(","));
  if (request.jsonSchemaPath) {
    const schemaText = readFileSync(request.jsonSchemaPath, "utf8");
    args.push("--json-schema", schemaText);
  }
  return Object.freeze(args);
}

/**
 * Create a ClaudeAdapter instance wrapped in the standard GoF middleware pipeline.
 * @param {StandardAdapterOptions} [options]
 * @returns {AgentAdapter}
 */
export function createClaudeAdapter(options = {}) {
  return createStandardAgentAdapter(
    {
      providerId: "claude",
      providerLabel: "ClaudeAdapter",
      defaultBinary: "claude",
      outDirPrefix: "factory-claude-out-",
      requireExternalSandbox: true,
      egressDescription: "Anthropic API egress",
      discloseLimits: { maxTurns: true },
      buildArgs: buildClaudeArgs,
      prepareEnvironment(request, traceparent) {
        const credEnvVar = resolveClaudeCredentialEnvVar(
          request.credential.envVar,
        );
        return {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            TRACEPARENT: traceparent,
            [credEnvVar]: request.credential.value,
          },
        };
      },
    },
    options,
  );
}
