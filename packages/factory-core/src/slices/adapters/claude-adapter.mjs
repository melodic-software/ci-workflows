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
import {
  findRunnerInstallRoot,
  missingRunnerRootProblem,
  READ_BLOCKED_ROOTS,
  readDenyRules,
  runnerRootDenyRead,
  underReadBlockedRoot,
} from "./runner-root.ts";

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

/**
 * Claude Code settings for an adapter leg: the sandbox, the read block (as `_agent-leg.yml` gives
 * run-claude-cli legs), and denies keeping sandboxed commands and the Read tool out of the
 * runner install root's registration files. The RUNNER_TEMP and runner-root checks assume a Linux
 * job running directly on the runner host: container jobs and Windows runners are unsupported.
 * @param {{ env?: Readonly<Record<string, string | undefined>>, findRunnerRoot?: () => string | undefined, warn?: (message: string) => void, platform?: NodeJS.Platform }} [runtime]
 * @returns {Record<string, unknown>}
 */
export function buildClaudeSettings(runtime = {}) {
  const env = runtime.env ?? process.env;
  const onActions = env.GITHUB_ACTIONS === "true";
  const runnerTemp = (env.RUNNER_TEMP ?? "").trim();
  if (
    onActions &&
    (runnerTemp === "" || !underReadBlockedRoot(runnerTemp, env.HOME ?? ""))
  ) {
    throw new SecurityGuardError(
      "claude-runner-temp-outside-read-block",
      `ClaudeAdapter needs RUNNER_TEMP under the home directory or ${READ_BLOCKED_ROOTS.join(", ")}; it is ${JSON.stringify(runnerTemp)}, so sandboxed commands could read the job's other temporary files`,
    );
  }
  const runnerRoot = onActions
    ? (runtime.findRunnerRoot ?? findRunnerInstallRoot)()
    : undefined;
  const platform = runtime.platform ?? process.platform;
  const problem = missingRunnerRootProblem(runnerRoot, env, platform);
  if (problem !== undefined) {
    throw new SecurityGuardError(
      "claude-runner-root-not-found",
      `ClaudeAdapter ${problem}`,
    );
  }
  if (onActions && runnerRoot === undefined && platform === "linux") {
    (runtime.warn ?? ((message) => process.stderr.write(`${message}\n`)))(
      "::warning::ClaudeAdapter found no Runner.Worker ancestor; Claude Code is not denied the runner install root's registration files",
    );
  }
  const denyRead = runnerRootDenyRead(runnerRoot);
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: {
        allowedDomains: ["github.com", "api.github.com"],
      },
      ...(denyRead.length > 0 ? { filesystem: { denyRead } } : {}),
    },
    permissions: {
      blockReadsOutsideWorkingDirectories: true,
      ...(denyRead.length > 0 ? { deny: readDenyRules(denyRead) } : {}),
    },
  };
}

/**
 * Build CLI arguments for `claude -p` without putting prompt text on argv,
 * matching `run-claude-cli` headless security flags (`--restricted`, `--permission-prompts none`,
 * `--no-session-persistence`, `--strict-mcp-config`, `mcp__*` disallow, and sandbox settings).
 * @param {AgentInvocation} request
 * @param {Parameters<typeof buildClaudeSettings>[0]} [runtime]
 * @returns {readonly string[]}
 */
export function buildClaudeArgs(request, runtime) {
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
    JSON.stringify(buildClaudeSettings(runtime)),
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
            CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
            [credEnvVar]: request.credential.value,
          },
        };
      },
    },
    options,
  );
}
