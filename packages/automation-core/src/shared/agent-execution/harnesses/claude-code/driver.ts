import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import type { HarnessFailureClassificationPolicy } from "../../failure-classifier.ts";
import { parseJsonLinesStream } from "../../stream-state.ts";
import { assertAllowedEffectsMatchedForTools, toolBaseName } from "../../tool-policy.ts";
import { buildStageLimits, selectStageMcpServers } from "../driver-common.ts";
import { buildProblemReportingMcpConfig } from "../harness-problem-mcp.ts";
import {
  buildIsolatedDriverEnv,
  createIsolatedHomeLayout,
  harnessTempBase,
} from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import { writeMcpConfigForHarness } from "../mcp-config.ts";
import type {
  HarnessDriver,
  HarnessManagedSettingsCheckInput,
  PreparedHarnessInvocation,
  PrepareHarnessInput,
} from "../types.ts";
import {
  DEFAULT_CLAUDE_MANAGED_SETTINGS_PATH,
  type ManagedSettingsIo,
  verifyClaudeManagedSettings,
} from "./managed-settings.ts";
import {
  buildClaudeSettingsDocument,
  containsPath,
  findRunnerInstallRoot,
  missingRunnerRootProblem,
  READ_BLOCKED_ROOTS,
  resolveSandboxReadOnlyPaths,
  runnerRootDenyRead,
  underReadBlockedRoot,
} from "./runner-root.ts";
import { handleClaudeEvent, parseClaudeLiveLogLine } from "./stream-claude.ts";
import {
  applyClaudeToolProfile,
  CLAUDE_MUTATING_TOOLS,
  CLAUDE_SHELL,
  resolveClaudeTools,
} from "./tools.ts";

const UNSUPPORTED_CLAUDE_SCHEMA_KEYS = new Set(["if", "then", "else"]);
// Tools that --restricted removes: https://code.claude.com/docs/en/cli-reference
const RESTRICTED_REMOVED_TOOLS = Object.freeze([CLAUDE_SHELL, "PowerShell", "WebFetch"]);
const READ_BLOCK_SHELL_HINT =
  "You are already in the repository root. Commands containing `cd` are refused. Pass paths as arguments.";

function assertRestrictedToolsLoaded(input: PrepareHarnessInput): void {
  const { invocation } = input;
  const loaded = new Set(resolveClaudeTools(invocation.tools ?? []));
  const missing = [
    ...new Set(
      resolveClaudeTools(invocation.allowedTools)
        .map(toolBaseName)
        .filter((tool) => RESTRICTED_REMOVED_TOOLS.includes(tool) && !loaded.has(tool)),
    ),
  ];
  if (missing.length > 0) {
    throw new SecurityGuardError(
      "RESTRICTED_TOOL_NOT_LOADED",
      `claude-code driver refuses allowedTools ${missing.join(", ")} without naming them in tools: --restricted removes them unless --tools lists them, so the agent would run without them`,
    );
  }
}

function assertRunnerTempReadBlocked(): void {
  const env = process.env;
  const runnerTemp = (env.RUNNER_TEMP ?? "").trim();
  if (runnerTemp === "" ? env.GITHUB_ACTIONS !== "true" : underReadBlockedRoot(runnerTemp)) {
    return;
  }
  throw new SecurityGuardError(
    "RUNNER_TEMP_OUTSIDE_READ_BLOCK",
    `claude-code driver refuses blockOutsideReads with the sandbox on while RUNNER_TEMP (${runnerTemp}) is outside ${READ_BLOCKED_ROOTS.join(", ")}: sandboxed commands could read the job's other temporary files`,
  );
}

function resolveExternalPluginCandidates(
  workingDir: string,
  realWorkingDir: string,
  pluginDirs: readonly string[] | undefined,
): readonly string[] {
  const external: string[] = [];
  for (const dir of pluginDirs ?? []) {
    const candidate = path.resolve(workingDir, dir);
    const realCandidate = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
    if (realCandidate !== realWorkingDir && containsPath(realCandidate, realWorkingDir)) {
      throw new SecurityGuardError(
        "PLUGIN_DIR_CONTAINS_WORKING_DIR",
        `claude-code driver refuses pluginDir "${dir}" because it is an ancestor of workingDir "${workingDir}"`,
      );
    }
    if (!containsPath(realWorkingDir, realCandidate)) {
      external.push(candidate);
    }
  }
  return external;
}

function appendAddDirs(
  args: string[],
  blockOutsideReads: boolean | undefined,
  readOnlyPaths: readonly string[],
  pluginDirs: readonly string[] | undefined,
): void {
  const dirs = new Set<string>();
  const canonicalSeen = new Set<string>();
  const addDir = (dir: string) => {
    const canonical = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
    if (canonicalSeen.has(canonical)) return;
    canonicalSeen.add(canonical);
    dirs.add(dir);
  };
  if (blockOutsideReads) {
    for (const dir of readOnlyPaths) addDir(dir);
  }
  for (const dir of pluginDirs ?? []) addDir(dir);
  for (const dir of dirs) args.push("--add-dir", dir);
}

function resolveRunnerRootForDriver(
  input: PrepareHarnessInput,
  onActions: boolean,
): string | undefined {
  if (input.runnerInstallRoot !== undefined || !onActions) {
    return input.runnerInstallRoot;
  }
  const runnerRoot = findRunnerInstallRoot();
  const problem = missingRunnerRootProblem(runnerRoot);
  if (problem !== undefined) {
    throw new SecurityGuardError("RUNNER_ROOT_NOT_FOUND", `claude-code driver ${problem}`);
  }
  if (runnerRoot === undefined && process.platform === "linux") {
    process.stderr.write(
      "::warning::claude-code driver found no Runner.Worker ancestor; Claude Code is not denied the runner install root's registration files\n",
    );
  }
  return runnerRoot;
}

function assertHarnessTempReadBlocked(
  blockOutsideReads: boolean | undefined,
  sandboxEnabled: boolean,
  onActions: boolean,
  rootDir: string,
): void {
  if (blockOutsideReads && sandboxEnabled && onActions && !underReadBlockedRoot(rootDir)) {
    throw new SecurityGuardError(
      "HARNESS_TEMP_OUTSIDE_READ_BLOCK",
      `claude-code driver refuses blockOutsideReads with the sandbox on while its harness root (${rootDir}) is outside ${READ_BLOCKED_ROOTS.join(", ")}: sandboxed commands could read its MCP and settings files`,
    );
  }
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
  extraAllowedTools: readonly string[] = [],
): void {
  const { invocation } = input;
  if (invocation.effort !== undefined) {
    args.push("--effort", invocation.effort);
  }
  if (schemaJsonText !== undefined) {
    args.push("--json-schema", schemaJsonText);
  }
  const tools = resolveClaudeTools(invocation.tools ?? []);
  const disallowed = resolveClaudeTools(invocation.disallowedTools ?? []);
  if (invocation.tools?.length === 0 || tools.length > 0) {
    args.push("--tools", tools.join(","));
  }
  const hasShell = tools.includes(CLAUDE_SHELL) && !disallowed.includes(CLAUDE_SHELL);
  if (invocation.blockOutsideReads && hasShell) {
    args.push("--append-system-prompt", READ_BLOCK_SHELL_HINT);
  }
  const allowedTools = [
    ...new Set([...resolveClaudeTools(invocation.allowedTools), ...extraAllowedTools]),
  ];
  if (allowedTools.length > 0) {
    args.push("--allowedTools", allowedTools.join(","));
  }
  if (disallowed.length > 0) {
    args.push("--disallowedTools", disallowed.join(","));
  }
  if (invocation.pluginDirs !== undefined) {
    for (const dir of invocation.pluginDirs) {
      args.push("--plugin-dir", dir);
    }
  }
}

function resolveClaudeAllowedDomains(
  invocation: PrepareHarnessInput["invocation"],
): readonly string[] {
  const defaultDomains =
    invocation.toolProfile === "readonly-verify" ? [] : ["github.com", "api.github.com"];
  return [...new Set([...defaultDomains, ...invocation.sandbox.allowNetworkHosts])];
}

const CLAUDE_CODE_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: true,
  preferProblemsWhenApiErrorPresent: true,
});

export const claudeCodeDriver: HarnessDriver = Object.freeze({
  id: "claude-code" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
  ownedConfigKeys: Object.freeze(["permissionMode", "strictMcpConfig", "hooks", "restricted"]),
  failureClassificationPolicy: CLAUDE_CODE_FAILURE_POLICY,
  mutatingTools: CLAUDE_MUTATING_TOOLS,
  resolveTools: resolveClaudeTools,
  parseStream(stdout: string, stdoutCut = false) {
    return parseJsonLinesStream(stdout, stdoutCut, {
      harness: "claude-code",
      handleEvent: handleClaudeEvent,
    });
  },
  parseLiveLogLine: parseClaudeLiveLogLine,
  verifyManagedSettings(input: HarnessManagedSettingsCheckInput) {
    const io = (input.io ?? {}) as ManagedSettingsIo;
    verifyClaudeManagedSettings(input.managedSettingsPath || DEFAULT_CLAUDE_MANAGED_SETTINGS_PATH, {
      ...io,
      authMode: io.authMode ?? input.authMode,
      loopbackBaseUrl: io.loopbackBaseUrl ?? input.env?.LANE_LOOPBACK_BASE_URL ?? "",
    });
  },

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const invocation = applyClaudeToolProfile(input.invocation);
    const effectiveInput: PrepareHarnessInput =
      invocation === input.invocation ? input : { ...input, invocation };
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatchedForTools(invocation, allowedEffects, CLAUDE_MUTATING_TOOLS);
    assertRestrictedToolsLoaded(effectiveInput);

    const sandboxEnabled = invocation.sandbox.mode !== "external";
    if (invocation.blockOutsideReads && sandboxEnabled) {
      assertRunnerTempReadBlocked();
    }

    const onActions = process.env.GITHUB_ACTIONS === "true";
    const runnerRoot = resolveRunnerRootForDriver(input, onActions);
    const layout = createIsolatedHomeLayout(input.tempRootDir ?? harnessTempBase());
    try {
      assertHarnessTempReadBlocked(
        invocation.blockOutsideReads,
        sandboxEnabled,
        onActions,
        layout.rootDir,
      );
      const stage = invocation.stage ?? "execution";
      const subset = buildHarnessManifestSubset({
        harness: "claude-code",
        stage,
        model: invocation.model,
        maxTurns: invocation.maxTurns,
        allowedTools: resolveClaudeTools(invocation.allowedTools),
        allowedEffects,
        hasOutputSchema: input.jsonSchema !== undefined || invocation.jsonSchemaPath !== undefined,
        pluginDirs: invocation.pluginDirs,
        skills: invocation.skills,
      });
      const manifestPath = layout.writeFile(
        "home/.claude/manifest.json",
        JSON.stringify(subset, null, 2),
      );
      const allowedDomains = resolveClaudeAllowedDomains(invocation);
      const { mcpEntries, extraAllowedTools, harnessProblemsSinkPath } =
        buildProblemReportingMcpConfig({
          enabled: Boolean(input.enableProblemReportingMcp),
          isSingleShotNoTools: invocation.tools !== undefined && invocation.tools.length === 0,
          baseMcpEntries: selectStageMcpServers(input, stage),
          rootDir: layout.rootDir,
          stage,
          runId: input.runId,
        });
      const mcpConfigPath = writeMcpConfigForHarness(layout, mcpEntries);

      const settingsRelativePath = "home/.claude/settings.json";
      // Absolute sandbox paths: https://code.claude.com/docs/en/settings-reference#sandbox-path-prefixes
      const harnessRoot = fs.realpathSync(layout.rootDir);
      const realWorkingDir = fs.existsSync(invocation.workingDir)
        ? fs.realpathSync(invocation.workingDir)
        : path.resolve(invocation.workingDir);
      const externalPluginCandidates = resolveExternalPluginCandidates(
        invocation.workingDir,
        realWorkingDir,
        invocation.pluginDirs,
      );
      const readOnlyPaths = resolveSandboxReadOnlyPaths(
        [...invocation.sandbox.readOnlyPaths, ...externalPluginCandidates],
        [harnessRoot, ...runnerRootDenyRead(runnerRoot)],
      );
      const denyRead = [
        ...[manifestPath, settingsRelativePath, mcpConfigPath]
          .filter((file): file is string => file !== undefined)
          .map((file) =>
            path.join(
              harnessRoot,
              path.relative(layout.rootDir, path.resolve(layout.rootDir, file)),
            ),
          ),
        ...runnerRootDenyRead(runnerRoot),
      ];
      const settingsPath = layout.writeFile(
        settingsRelativePath,
        JSON.stringify(
          buildClaudeSettingsDocument({
            sandboxEnabled,
            allowedDomains,
            denyRead,
            readOnlyPaths,
            permissionMode: invocation.permissionMode,
            blockOutsideReads: invocation.blockOutsideReads,
          }),
          null,
          2,
        ),
      );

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
        "--permission-prompts",
        "none",
      ];
      appendAddDirs(args, invocation.blockOutsideReads, readOnlyPaths, invocation.pluginDirs);
      if (mcpConfigPath !== undefined) args.push("--mcp-config", mcpConfigPath);
      const schemaJsonText = input.jsonSchema
        ? JSON.stringify(sanitizeClaudeOutputSchema(input.jsonSchema))
        : undefined;
      pushOptionalClaudeFlags(args, effectiveInput, schemaJsonText, extraAllowedTools);

      const { discloseLimits, limitsNotice } = buildStageLimits(input, stage);
      const deadlineMs = discloseLimits.deadlineAt
        ? Date.parse(discloseLimits.deadlineAt)
        : Number.NaN;
      const env = buildIsolatedDriverEnv({
        baseEnv: input.baseEnv,
        layout,
        invocation,
        driverVars: {
          AUTOMATION_HARNESS_MANIFEST: manifestPath,
          AUTOMATION_MAX_TURNS: String(Math.max(1, Math.trunc(invocation.maxTurns))),
          ...(Number.isFinite(deadlineMs)
            ? { AUTOMATION_DEADLINE_EPOCH_MS: String(deadlineMs) }
            : {}),
          CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
          CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
          // 1-hour writes cost more and help only past 5 idle minutes: https://code.claude.com/docs/en/prompt-caching#cache-lifetime
          CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
        },
      });

      return Object.freeze({
        harness: "claude-code" as const,
        command: "claude",
        args: Object.freeze(args),
        stdinText: input.promptText + limitsNotice,
        cwd: invocation.workingDir,
        env,
        isolatedHomeDir: layout.homeDir,
        settingsFiles: Object.freeze([...layout.createdFiles]),
        supportsNativeOutputSchema: true,
        discloseLimits,
        ...(harnessProblemsSinkPath === undefined ? {} : { harnessProblemsSinkPath }),
        cleanup: () => layout.cleanup(),
      });
    } catch (error) {
      layout.cleanup();
      throw error;
    }
  },
});
