/**
 * Zone 2 Claude Code CLI driver with isolated `0700` `$HOME`, `0600` settings/MCP configs,
 * `--restricted --strict-mcp-config`, native `--json-schema`, and `#1456` `maxTurns` disclosure.
 */

import fs from "node:fs";
import path from "node:path";
import { SecurityGuardError } from "#shared/kernel/index.ts";
import {
  assertAllowedEffectsMatched,
  resolveToolsForHarness,
} from "../../capabilities.ts";
import { formatLimitsNotice } from "../../limits-notice.ts";
import {
  buildIsolatedDriverEnv,
  createIsolatedHomeLayout,
} from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import {
  selectMcpServersForStage,
  writeMcpConfigForHarness,
} from "../mcp-config.ts";
import type {
  HarnessDriver,
  PreparedHarnessInvocation,
  PrepareHarnessInput,
} from "../types.ts";

const UNSUPPORTED_CLAUDE_SCHEMA_KEYS = new Set(["if", "then", "else"]);
// https://code.claude.com/docs/en/settings-reference#sandboxed-commands-under-the-block
export const READ_BLOCKED_ROOTS = Object.freeze([
  "/Users",
  "/home",
  "/root",
  "/Volumes",
  "/mnt",
  "/media",
  "/run/media",
  "/srv",
]);

// `--restricted` removes these built-in tools unless `--tools` names them
// (https://code.claude.com/docs/en/cli-reference), so `--allowedTools` alone grants nothing.
const RESTRICTED_REMOVED_TOOLS = Object.freeze([
  "Bash",
  "PowerShell",
  "WebFetch",
]);

function toolBaseName(rule: string): string {
  const paren = rule.indexOf("(");
  return (paren === -1 ? rule : rule.slice(0, paren)).trim();
}

function assertRestrictedToolsLoaded(input: PrepareHarnessInput): void {
  const { invocation } = input;
  const loaded = new Set(
    resolveToolsForHarness(invocation.tools ?? [], "claude-code"),
  );
  const missing = [
    ...new Set(
      resolveToolsForHarness(invocation.allowedTools, "claude-code")
        .map(toolBaseName)
        .filter(
          (tool) =>
            RESTRICTED_REMOVED_TOOLS.includes(tool) && !loaded.has(tool),
        ),
    ),
  ];
  if (missing.length > 0) {
    throw new SecurityGuardError(
      "RESTRICTED_TOOL_NOT_LOADED",
      `claude-code driver refuses allowedTools ${missing.join(", ")} without naming them in tools: --restricted removes them unless --tools lists them, so the agent would run without them`,
    );
  }
}

function underReadBlockedRoot(dir: string): boolean {
  const resolved = fs.existsSync(dir)
    ? fs.realpathSync(dir)
    : path.resolve(dir);
  return READ_BLOCKED_ROOTS.some(
    (root) => resolved === root || resolved.startsWith(`${root}/`),
  );
}

function assertRunnerTempReadBlocked(): void {
  const env = process.env;
  const runnerTemp = (env.RUNNER_TEMP ?? "").trim();
  if (
    runnerTemp === ""
      ? env.GITHUB_ACTIONS !== "true"
      : underReadBlockedRoot(runnerTemp)
  ) {
    return;
  }
  throw new SecurityGuardError(
    "RUNNER_TEMP_OUTSIDE_READ_BLOCK",
    `claude-code driver refuses blockOutsideReads with the sandbox on while RUNNER_TEMP (${runnerTemp}) is outside ${READ_BLOCKED_ROOTS.join(", ")}: sandboxed commands could read the job's other temporary files`,
  );
}

function sanitizeClaudeOutputSchema(
  schema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_CLAUDE_SCHEMA_KEYS.has(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function pushOptionalClaudeFlags(
  args: string[],
  input: PrepareHarnessInput,
  schemaJsonText: string | undefined,
): void {
  const { invocation } = input;
  if (invocation.effort !== undefined) {
    args.push("--effort", invocation.effort);
  }
  if (schemaJsonText !== undefined) {
    args.push("--json-schema", schemaJsonText);
  }
  if (invocation.tools !== undefined && invocation.tools.length > 0) {
    const tools = resolveToolsForHarness(invocation.tools, "claude-code");
    if (tools.length > 0) {
      args.push("--tools", tools.join(","));
    }
  }
  const allowedTools = resolveToolsForHarness(
    invocation.allowedTools,
    "claude-code",
  );
  if (allowedTools.length > 0) {
    args.push("--allowedTools", allowedTools.join(","));
  }
  if (
    invocation.disallowedTools !== undefined &&
    invocation.disallowedTools.length > 0
  ) {
    const disallowed = resolveToolsForHarness(
      invocation.disallowedTools,
      "claude-code",
    );
    args.push("--disallowedTools", disallowed.join(","));
  }
  if (invocation.pluginDirs !== undefined) {
    for (const dir of invocation.pluginDirs) {
      args.push("--plugin-dir", dir);
    }
  }
}

export const claudeCodeDriver: HarnessDriver = Object.freeze({
  id: "claude-code" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
  ownedConfigKeys: Object.freeze([
    "permissionMode",
    "strictMcpConfig",
    "hooks",
    "restricted",
  ]),

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatched(invocation, allowedEffects);
    assertRestrictedToolsLoaded(input);

    if (invocation.permissionMode === "bypassPermissions") {
      throw new SecurityGuardError(
        "BYPASS_PERMISSIONS_FORBIDDEN",
        "claude-code driver refuses permissionMode=bypassPermissions",
      );
    }

    if (
      invocation.blockOutsideReads &&
      invocation.sandbox.mode !== "external"
    ) {
      assertRunnerTempReadBlocked();
    }

    const layout = createIsolatedHomeLayout(input.tempRootDir);
    const stage = invocation.stage ?? "execution";
    const subset = buildHarnessManifestSubset({
      harness: "claude-code",
      stage,
      model: invocation.model,
      maxTurns: invocation.maxTurns,
      allowedTools: resolveToolsForHarness(
        invocation.allowedTools,
        "claude-code",
      ),
      allowedEffects,
      hasOutputSchema:
        input.jsonSchema !== undefined ||
        invocation.jsonSchemaPath !== undefined,
      pluginDirs: invocation.pluginDirs,
      skills: invocation.skills,
    });
    const manifestPath = layout.writeFile(
      "home/.claude/manifest.json",
      JSON.stringify(subset, null, 2),
    );
    const sandboxEnabled = invocation.sandbox.mode !== "external";
    const allowedDomains = [
      ...new Set([
        "github.com",
        "api.github.com",
        ...invocation.sandbox.allowNetworkHosts,
      ]),
    ];
    const settingsPath = layout.writeFile(
      "home/.claude/settings.json",
      JSON.stringify(
        {
          disableAllHooks: true,
          cleanupPeriodDays: 1,
          ...(sandboxEnabled
            ? {
                sandbox: {
                  enabled: true,
                  allowUnsandboxedCommands: false,
                  failIfUnavailable: true,
                  network: { allowedDomains },
                },
              }
            : {}),
          permissions: {
            defaultMode: invocation.permissionMode ?? "acceptEdits",
            ...(invocation.blockOutsideReads
              ? { blockReadsOutsideWorkingDirectories: true }
              : {}),
          },
        },
        null,
        2,
      ),
    );

    const mcpEntries = selectMcpServersForStage({
      servers: input.mcpServers,
      stage,
      mcpSecrets: input.mcpSecrets,
      allowInsecureLocalHttp: input.allowInsecureLocalHttp,
    });
    const mcpResult = writeMcpConfigForHarness({
      harness: "claude-code",
      layout,
      entries: mcpEntries,
    });

    const args = [
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
      "--model",
      invocation.model,
      "--max-turns",
      String(Math.max(1, Math.trunc(invocation.maxTurns))),
      "--settings",
      settingsPath,
      "--strict-mcp-config",
      "--restricted",
    ];
    if (mcpResult.configPath !== undefined) {
      args.push("--mcp-config", mcpResult.configPath);
    }

    const schemaJsonText =
      input.jsonSchema !== undefined
        ? JSON.stringify(sanitizeClaudeOutputSchema(input.jsonSchema))
        : undefined;
    pushOptionalClaudeFlags(args, input, schemaJsonText);

    const discloseLimits = Object.freeze({ maxTurns: true });
    const stdinText =
      input.promptText +
      formatLimitsNotice(discloseLimits, invocation.maxTurns);
    const env = buildIsolatedDriverEnv({
      baseEnv: input.baseEnv,
      layout,
      invocation,
      driverVars: {
        AUTOMATION_HARNESS_MANIFEST: manifestPath,
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      },
    });

    return Object.freeze({
      harness: "claude-code" as const,
      transportKind: "process" as const,
      command: "claude",
      args: Object.freeze(args),
      stdinText,
      cwd: invocation.workingDir,
      env,
      isolatedHomeDir: layout.homeDir,
      settingsFiles: Object.freeze([...layout.createdFiles]),
      supportsNativeOutputSchema: true,
      discloseLimits,
      cleanup: () => layout.cleanup(),
    });
  },
});
