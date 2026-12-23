/**
 * Zone 2 Gemini CLI driver (`gemini --output-format stream-json --approval-mode ...`)
 * WITHOUT unsupported `--output-schema`, configuring isolated system settings & trusted folders.
 */

import {
  assertAllowedEffectsMatched,
  assertOutsideReadRestrictionSupported,
  resolveToolsForHarness,
} from "../../capabilities.ts";
import {
  buildStageDiscloseLimits,
  formatLimitsNotice,
} from "../../limits-notice.ts";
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

export const geminiCliDriver: HarnessDriver = Object.freeze({
  id: "gemini-cli" as const,
  supportsNativeOutputSchema: false,
  defaultEnvVar: "GEMINI_API_KEY",
  ownedConfigKeys: Object.freeze([
    "approvalMode",
    "systemSettingsPath",
    "trustedFoldersPath",
  ]),

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatched(invocation, allowedEffects);
    assertOutsideReadRestrictionSupported(invocation, "gemini-cli");

    const layout = createIsolatedHomeLayout(input.tempRootDir);
    const stage = invocation.stage ?? "execution";
    const resolvedTools = resolveToolsForHarness(
      invocation.allowedTools,
      "gemini-cli",
    );
    const subset = buildHarnessManifestSubset({
      harness: "gemini-cli",
      stage,
      model: invocation.model,
      maxTurns: invocation.maxTurns,
      allowedTools: resolvedTools,
      allowedEffects,
      hasOutputSchema:
        input.jsonSchema !== undefined ||
        invocation.jsonSchemaPath !== undefined,
    });
    layout.writeFile(
      "gemini-home/manifest.json",
      JSON.stringify(subset, null, 2),
    );

    const mcpEntries = selectMcpServersForStage({
      servers: input.mcpServers,
      stage,
      mcpSecrets: input.mcpSecrets,
      allowInsecureLocalHttp: input.allowInsecureLocalHttp,
    });
    const mcpResult = writeMcpConfigForHarness({
      harness: "gemini-cli",
      layout,
      entries: mcpEntries,
    });

    const systemSettingsPath = layout.writeFile(
      "gemini-home/system-settings.json",
      JSON.stringify(
        {
          tools: { allowed: resolvedTools },
          ...(Object.keys(mcpResult.serverMap).length > 0
            ? { mcpServers: mcpResult.serverMap }
            : {}),
        },
        null,
        2,
      ),
    );
    const trustedFoldersPath = layout.writeFile(
      "gemini-home/trusted-folders.json",
      JSON.stringify({ [invocation.workingDir]: "TRUST_FOLDER" }, null, 2),
    );

    const isWriteAllowed = allowedEffects.some(
      (effect) => effect !== "read-only",
    );
    const approvalMode = isWriteAllowed ? "auto_edit" : "plan";
    const args = [
      "--output-format",
      "stream-json",
      "--approval-mode",
      approvalMode,
      "--model",
      invocation.model,
    ];

    const schemaPromptSuffix =
      input.jsonSchema !== undefined
        ? `\n\n[output-schema-contract]\nRespond with a valid JSON object satisfying this JSON Schema:\n${JSON.stringify(input.jsonSchema)}\n`
        : "";

    const env = buildIsolatedDriverEnv({
      baseEnv: input.baseEnv,
      layout,
      invocation,
      driverVars: {
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettingsPath,
        GEMINI_CLI_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
      },
    });

    const discloseLimits = buildStageDiscloseLimits({
      stage,
      maxTurns: false,
      timeoutMs: input.timeoutMs,
      startedAtMs: input.startedAtMs,
    });
    const limitsNotice = formatLimitsNotice(
      discloseLimits,
      invocation.maxTurns,
      { stage },
    );

    return Object.freeze({
      harness: "gemini-cli" as const,
      transportKind: "process" as const,
      command: "gemini",
      args: Object.freeze(args),
      stdinText: input.promptText + limitsNotice + schemaPromptSuffix,
      cwd: invocation.workingDir,
      env,
      isolatedHomeDir: layout.homeDir,
      settingsFiles: Object.freeze([...layout.createdFiles]),
      supportsNativeOutputSchema: false,
      discloseLimits,
      cleanup: () => layout.cleanup(),
    });
  },
});
