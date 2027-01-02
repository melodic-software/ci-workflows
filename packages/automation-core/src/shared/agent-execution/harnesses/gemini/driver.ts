import fs from "node:fs";
import path from "node:path";

import { type AllowedEffect, SecurityGuardError } from "#shared/kernel/index.ts";

import { OWNED_CLI_FLAGS_TO_REJECT } from "../../constants.ts";
import type { HarnessFailureClassificationPolicy } from "../../failure-classifier.ts";
import { parseJsonLinesStream } from "../../stream-state.ts";
import { assertAllowedEffectsMatchedForTools } from "../../tool-policy.ts";
import {
  assertHostedRunnerOnly,
  buildStageLimits,
  standardsVariables,
  WORKSPACE_WRITE_EFFECTS,
} from "../driver-common.ts";
import {
  buildIsolatedDriverEnv,
  createIsolatedHomeLayout,
  harnessTempBase,
} from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import type { HarnessDriver, PreparedHarnessInvocation, PrepareHarnessInput } from "../types.ts";
import { flushGeminiAssistantDeltas, handleGeminiEvent } from "./stream-gemini.ts";
import {
  GEMINI_MUTATING_TOOLS,
  type GeminiToolPolicy,
  resolveGeminiToolPolicy,
  resolveGeminiTools,
} from "./tools.ts";

const GEMINI_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: false,
  preferProblemsWhenApiErrorPresent: false,
});

const INCOMPATIBLE_MODEL_PATTERN = /^(?:haiku|sonnet|opus|best|claude-|gpt-|o[134]-|codex-)/iu;

const REDACTED_SUBPROCESS_ENV_KEYS: readonly string[] = Object.freeze([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_AUTH_JSON",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
]);

function assertGeminiModelCompatible(model: string): void {
  const trimmed = model.trim();
  if (trimmed === "" || INCOMPATIBLE_MODEL_PATTERN.test(trimmed)) {
    throw new SecurityGuardError(
      "MODEL_INCOMPATIBLE",
      `gemini driver refuses non-Gemini model "${model}"`,
    );
  }
}

function collectUnsupportedRestrictions(
  input: PrepareHarnessInput,
  includesShell: boolean,
): readonly string[] {
  const { invocation } = input;
  const checks: readonly (readonly [boolean, string])[] = [
    [Boolean(invocation.blockOutsideReads), "blockOutsideReads"],
    [invocation.harnessSettings !== undefined, "harnessSettings"],
    [Boolean(invocation.tools?.length), "tools"],
    [Boolean(invocation.pluginDirs?.length), "pluginDirs"],
    [Boolean(invocation.skills?.length), "skills"],
    [invocation.sandbox.readOnlyPaths.length > 0, "sandbox.readOnlyPaths"],
    [Boolean(input.mcpServers?.length), "mcpServers"],
    [invocation.toolProfile === "readonly-verify", "toolProfile=readonly-verify"],
    [invocation.toolProfile === "readonly-research", "toolProfile=readonly-research"],
    [includesShell && invocation.sandbox.mode !== "external", "sandbox.mode=bwrap with shell"],
  ];
  return checks.filter(([failed]) => failed).map(([, name]) => name);
}

function assertNoUntrustedWorkspaceGeminiConfig(workingDir: string): void {
  const workspaceGeminiDir = path.join(workingDir, ".gemini");
  if (fs.existsSync(workspaceGeminiDir)) {
    throw new SecurityGuardError(
      "UNTRUSTED_WORKSPACE_CONFIG_FORBIDDEN",
      `gemini driver refuses workspace containing untrusted .gemini/ configuration directory (${workspaceGeminiDir})`,
    );
  }
}

function assertGeminiSupportedRestrictions(
  input: PrepareHarnessInput,
  includesShell: boolean,
): void {
  const unsupported = collectUnsupportedRestrictions(input, includesShell);
  if (unsupported.length > 0) {
    throw new SecurityGuardError(
      "HARNESS_CAPABILITY_UNSUPPORTED",
      `gemini driver cannot enforce requested restrictions: ${unsupported.join(", ")}`,
    );
  }
}

function resolveGeminiApprovalMode(
  invocation: PrepareHarnessInput["invocation"],
  allowedEffects: readonly AllowedEffect[],
): { readonly approvalMode: "plan" | "auto_edit"; readonly isReadOnly: boolean } {
  if (invocation.permissionMode === "bypassPermissions") {
    throw new SecurityGuardError(
      "BYPASS_PERMISSIONS_FORBIDDEN",
      "gemini driver refuses bypassPermissions",
    );
  }
  const allowsWorkspaceWrite = allowedEffects.some((effect) => WORKSPACE_WRITE_EFFECTS.has(effect));
  const isReadOnly =
    invocation.toolProfile === "readonly-inspect" ||
    invocation.toolProfile === "readonly-verify" ||
    invocation.permissionMode === "read-only" ||
    !allowsWorkspaceWrite;
  return { approvalMode: isReadOnly ? "plan" : "auto_edit", isReadOnly };
}

function buildGeminiSettingsJson(
  approvalMode: "plan" | "auto_edit",
  toolPolicy: GeminiToolPolicy,
  maxTurns: number,
): string {
  return JSON.stringify(
    {
      general: { defaultApprovalMode: approvalMode, enableAutoUpdate: false },
      model: { maxSessionTurns: Math.max(1, Math.trunc(maxTurns)) },
      security: {
        folderTrust: { enabled: true },
        disableYoloMode: true,
        environmentVariableRedaction: { enabled: true, blocked: REDACTED_SUBPROCESS_ENV_KEYS },
      },
      hooksConfig: { enabled: false },
      mcp: { allowed: ["__melodic_disabled_mcp__"], excluded: ["*"] },
      mcpServers: {},
      extensions: { disabled: ["*"] },
      context: { fileName: ["AGENTS.md"] },
      tools: {
        core: toolPolicy.coreTools,
        exclude: toolPolicy.excludedTools,
        allowed: toolPolicy.preapprovedTools,
      },
      privacy: { usageStatisticsEnabled: false },
    },
    null,
    2,
  );
}

function formatSchemaPromptInstruction(
  jsonSchema: Readonly<Record<string, unknown>> | undefined,
): string {
  if (jsonSchema === undefined) {
    return "";
  }
  return `\n\n[structured-output-contract]\nRespond with a single valid JSON document matching this JSON Schema (no surrounding commentary):\n${JSON.stringify(jsonSchema)}`;
}

function assertNoForbiddenFlags(args: readonly string[]): void {
  for (const arg of args) {
    if (OWNED_CLI_FLAGS_TO_REJECT.has(arg)) {
      throw new SecurityGuardError(
        "FORBIDDEN_CLI_FLAG",
        `gemini driver refuses forbidden CLI flag "${arg}"`,
      );
    }
  }
}

export const geminiDriver: HarnessDriver = Object.freeze({
  id: "gemini" as const,
  supportsNativeOutputSchema: false,
  defaultEnvVar: "GEMINI_API_KEY",
  ownedConfigKeys: Object.freeze(["model", "approval-mode", "output-format", "yolo"]),
  failureClassificationPolicy: GEMINI_FAILURE_POLICY,
  mutatingTools: GEMINI_MUTATING_TOOLS,
  resolveTools: resolveGeminiTools,
  parseStream(stdout: string, stdoutCut = false) {
    return parseJsonLinesStream(stdout, stdoutCut, {
      harness: "gemini",
      handleEvent: handleGeminiEvent,
      onEnd: flushGeminiAssistantDeltas,
    });
  },
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    const stage = invocation.stage ?? "ad-hoc";
    assertAllowedEffectsMatchedForTools(invocation, allowedEffects, GEMINI_MUTATING_TOOLS);
    assertHostedRunnerOnly("gemini", input);
    assertGeminiModelCompatible(invocation.model);

    const { approvalMode, isReadOnly } = resolveGeminiApprovalMode(invocation, allowedEffects);
    const toolPolicy = resolveGeminiToolPolicy(invocation, isReadOnly);
    assertGeminiSupportedRestrictions(input, toolPolicy.includesShell);
    assertNoUntrustedWorkspaceGeminiConfig(invocation.workingDir);
    const layout = createIsolatedHomeLayout(input.tempRootDir ?? harnessTempBase());

    try {
      const manifestSubset = buildHarnessManifestSubset({
        harness: "gemini",
        stage,
        model: invocation.model,
        maxTurns: invocation.maxTurns,
        allowedTools: toolPolicy.coreTools,
        allowedEffects,
        hasOutputSchema: input.jsonSchema !== undefined,
        pluginDirs: invocation.pluginDirs,
        skills: invocation.skills,
      });
      const manifestPath = layout.writeFile(
        "harness-manifest.json",
        JSON.stringify(manifestSubset, null, 2),
      );

      const geminiDir = path.join(layout.homeDir, ".gemini");
      fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
      const settingsPath = layout.writeFile(
        path.join("home", ".gemini", "settings.json"),
        buildGeminiSettingsJson(approvalMode, toolPolicy, invocation.maxTurns),
      );

      const args = [
        "-p",
        "",
        "--output-format",
        "stream-json",
        "--model",
        invocation.model,
        "--approval-mode",
        approvalMode,
      ];
      assertNoForbiddenFlags(args);

      const { discloseLimits, limitsNotice } = buildStageLimits(input, stage, { maxTurns: false });
      const stdinText =
        input.promptText + formatSchemaPromptInstruction(input.jsonSchema) + limitsNotice;

      const { shellPath, standardsDir } = invocation;
      const basePath = (input.baseEnv ?? process.env).PATH ?? "";
      const env = buildIsolatedDriverEnv({
        baseEnv: input.baseEnv,
        layout,
        invocation,
        driverVars: {
          ...(standardsDir === undefined || !toolPolicy.includesShell
            ? {}
            : standardsVariables(standardsDir)),
          ...(shellPath === undefined || !toolPolicy.includesShell
            ? {}
            : { PATH: `${shellPath}:${basePath}` }),
          AUTOMATION_HARNESS_MANIFEST: manifestPath,
          GEMINI_CLI_SYSTEM_SETTINGS_PATH: settingsPath,
          NO_COLOR: "1",
        },
      });

      return Object.freeze({
        harness: "gemini" as const,
        command: "gemini",
        args: Object.freeze(args),
        stdinText,
        cwd: invocation.workingDir,
        env,
        isolatedHomeDir: layout.homeDir,
        settingsFiles: Object.freeze([...layout.createdFiles]),
        supportsNativeOutputSchema: false,
        discloseLimits,
        cleanup: () => layout.cleanup(),
      });
    } catch (error) {
      layout.cleanup();
      throw error;
    }
  },
});
