import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import type { HarnessFailureClassificationPolicy } from "../../failure-classifier.ts";
import { formatOrchestrationGuidance } from "../../orchestration-guidance.ts";
import { parseJsonLinesStream } from "../../stream-state.ts";
import { assertAllowedEffectsMatchedForTools } from "../../tool-policy.ts";
import { buildStageLimits, selectStageMcpServers } from "../driver-common.ts";
import { buildProblemReportingMcpConfig } from "../harness-problem-mcp.ts";
import {
  buildIsolatedDriverEnv,
  createIsolatedHomeLayout,
  harnessTempBase,
} from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import { writeMcpConfigForHarness } from "../mcp-config.ts";
import {
  MACHINE_ENVIRONMENT_FILE,
  resolveRunnerRoot,
  runnerRootDenyRead,
} from "../runner-files.ts";
import type {
  HarnessDriver,
  HarnessManagedSettingsCheckInput,
  PreparedHarnessInvocation,
  PrepareHarnessInput,
} from "../types.ts";
import { writeBranchConfig } from "./branch-config.ts";
import { prepareProtectedPaths } from "./checkout-placeholders.ts";
import {
  DEFAULT_CLAUDE_MANAGED_SETTINGS_PATH,
  type ManagedSettingsIo,
  verifyClaudeManagedSettings,
} from "./managed-settings.ts";
import {
  assertRunnerTempReadBlocked,
  buildClaudeSettingsDocument,
  READ_BLOCKED_ROOTS,
  resolveExternalPluginCandidates,
  resolveSandboxReadOnlyPaths,
  underReadBlockedRoot,
} from "./runner-root.ts";
import { collectDenyRules } from "./shared-refusals.ts";
import {
  createStartupFiles,
  envScrub,
  extendShellPath,
  hiddenNames,
  sharePackages,
  shareStandards,
  writeLimits,
} from "./shell-isolation.ts";
import { handleClaudeEvent, isClaudeResultLine, parseClaudeLiveLogLine } from "./stream-claude.ts";
import {
  addSubagentTools,
  claudeSubagentSupport,
  dropUnusableSettings,
  mergeSubagentSettings,
  removeNewWorktrees,
} from "./subagents.ts";
import {
  applyClaudeToolProfile,
  assertPowerfulToolsNamed,
  CLAUDE_MUTATING_TOOLS,
  confinesReads,
  limitEditsToDir,
  loadsShell,
  opensAllHosts,
  resolveClaudeAllowRules,
  resolveClaudeLoadedTools,
  resolveClaudeTools,
} from "./tools.ts";
import { createClaudeWebAccessWatch } from "./web-access.ts";

const UNSUPPORTED_CLAUDE_SCHEMA_KEYS = new Set(["if", "then", "else"]);
const READ_BLOCK_SHELL_HINT =
  "You are already in the repository root. Commands containing `cd` are refused. Pass paths as arguments.";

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
  realWorkingDir: string,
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
  const tools = addSubagentTools(resolveClaudeLoadedTools(invocation), invocation.harnessSettings);
  const disallowed = resolveClaudeTools(invocation.disallowedTools ?? []);
  args.push("--tools", tools.join(","));
  if (invocation.blockOutsideReads && loadsShell(invocation)) {
    args.push("--append-system-prompt", READ_BLOCK_SHELL_HINT);
  }
  const allowedTools = [
    ...new Set([
      ...limitEditsToDir(resolveClaudeAllowRules(invocation), realWorkingDir),
      ...extraAllowedTools,
    ]),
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

const CLAUDE_CODE_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: true,
  preferProblemsWhenApiErrorPresent: true,
});

export const claudeCodeDriver: HarnessDriver = Object.freeze({
  id: "claude-code" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
  ownedConfigKeys: Object.freeze([
    "permissionMode",
    "strictMcpConfig",
    "hooks",
    "projectConfigRoot",
  ]),
  failureClassificationPolicy: CLAUDE_CODE_FAILURE_POLICY,
  mutatingTools: CLAUDE_MUTATING_TOOLS,
  subagents: claudeSubagentSupport,
  resolveTools: resolveClaudeTools,
  parseStream(stdout: string, stdoutCut = false) {
    return parseJsonLinesStream(stdout, stdoutCut, {
      harness: "claude-code",
      handleEvent: handleClaudeEvent,
    });
  },
  isResultLine: isClaudeResultLine,
  parseLiveLogLine: parseClaudeLiveLogLine,
  createWebAccessWatch: createClaudeWebAccessWatch,
  verifyManagedSettings(input: HarnessManagedSettingsCheckInput) {
    const io = (input.io ?? {}) as ManagedSettingsIo;
    verifyClaudeManagedSettings(input.managedSettingsPath || DEFAULT_CLAUDE_MANAGED_SETTINGS_PATH, {
      ...io,
      authMode: io.authMode ?? input.authMode,
      loopbackBaseUrl: io.loopbackBaseUrl ?? input.env?.LANE_LOOPBACK_BASE_URL ?? "",
    });
  },

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const invocation = dropUnusableSettings(applyClaudeToolProfile(input.invocation));
    const effectiveInput: PrepareHarnessInput =
      invocation === input.invocation ? input : { ...input, invocation };
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatchedForTools(invocation, allowedEffects, CLAUDE_MUTATING_TOOLS);
    assertPowerfulToolsNamed(invocation);

    const sandboxEnabled = invocation.sandbox.mode !== "external";
    const shellReachesAllHosts = opensAllHosts(invocation);
    if (invocation.blockOutsideReads && sandboxEnabled) {
      assertRunnerTempReadBlocked();
    }

    const denyRules = collectDenyRules(invocation.standardsDir);

    const onActions = process.env.GITHUB_ACTIONS === "true";
    const runnerRoot = resolveRunnerRoot("claude-code", input.runnerInstallRoot);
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
      const { mcpEntries, extraAllowedTools, harnessProblemsSinkPath } =
        buildProblemReportingMcpConfig({
          enabled: Boolean(input.enableProblemReportingMcp),
          isSingleShotNoTools: invocation.tools !== undefined && invocation.tools.length === 0,
          baseMcpEntries: selectStageMcpServers(input, stage),
          rootDir: layout.rootDir,
          stage,
          runId: input.runId,
        });
      createStartupFiles(layout.writeFile);
      const hiddenEnvNames = hiddenNames(invocation.credential);
      const mcpConfigPath = writeMcpConfigForHarness(layout, mcpEntries, hiddenEnvNames);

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
      const standards = shareStandards(invocation, sandboxEnabled);
      const readOnlyPaths = resolveSandboxReadOnlyPaths(
        [
          ...invocation.sandbox.readOnlyPaths,
          ...standards.readOnlyPaths,
          ...sharePackages(invocation, sandboxEnabled).readOnlyPaths,
          ...externalPluginCandidates,
        ],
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
        MACHINE_ENVIRONMENT_FILE,
        ...runnerRootDenyRead(runnerRoot),
      ];
      const settingsPath = layout.writeFile(
        settingsRelativePath,
        JSON.stringify(
          buildClaudeSettingsDocument({
            subagentSettings: mergeSubagentSettings(invocation.harnessSettings, input.timeoutMs),
            sandboxEnabled,
            denyRead,
            writeLimits: writeLimits(harnessRoot),
            secretEnvNames: hiddenEnvNames,
            readOnlyPaths,
            permissionMode: invocation.permissionMode,
            shellReachesAllHosts,
            blockOutsideReads: confinesReads(invocation),
            denyRules,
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
        "--project-config-root",
        writeBranchConfig(layout, realWorkingDir),
        "--permission-prompts",
        "none",
      ];
      appendAddDirs(args, invocation.blockOutsideReads, readOnlyPaths, invocation.pluginDirs);
      if (mcpConfigPath !== undefined) args.push("--mcp-config", mcpConfigPath);
      const schemaJsonText = input.jsonSchema
        ? JSON.stringify(sanitizeClaudeOutputSchema(input.jsonSchema))
        : undefined;
      pushOptionalClaudeFlags(
        args,
        effectiveInput,
        realWorkingDir,
        schemaJsonText,
        extraAllowedTools,
      );

      const { discloseLimits, limitsNotice } = buildStageLimits(effectiveInput, stage);
      const guidance = formatOrchestrationGuidance(invocation, claudeSubagentSupport.instructions);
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
          ...standards.env,
          ...extendShellPath(invocation, layout.writeFile),
          ...envScrub(invocation, sandboxEnabled),
          CLAUDE_CODE_DISABLE_ARTIFACT: "1",
          CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
          // 1-hour writes cost more and help only past 5 idle minutes: https://code.claude.com/docs/en/prompt-caching#cache-lifetime
          CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
        },
      });

      return Object.freeze({
        harness: "claude-code" as const,
        command: "claude",
        args: Object.freeze(args),
        stdinText: input.promptText + guidance + limitsNotice,
        cwd: invocation.workingDir,
        env,
        isolatedHomeDir: layout.homeDir,
        settingsFiles: Object.freeze([...layout.createdFiles]),
        supportsNativeOutputSchema: true,
        shellReachesAllHosts,
        discloseLimits,
        ...(harnessProblemsSinkPath === undefined ? {} : { harnessProblemsSinkPath }),
        prepareCheckout: () => {
          const removeWorktrees = removeNewWorktrees(realWorkingDir);
          const restore = prepareProtectedPaths(invocation, sandboxEnabled, realWorkingDir);
          return () => {
            try {
              removeWorktrees();
            } finally {
              restore();
            }
          };
        },
        cleanup: () => layout.cleanup(),
      });
    } catch (error) {
      layout.cleanup();
      throw error;
    }
  },
});
