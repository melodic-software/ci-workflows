/**
 * Zone 2 OpenCode CLI driver with isolated `$HOME` and `$XDG_CONFIG_HOME/opencode/opencode.json`.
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

export const opencodeDriver: HarnessDriver = Object.freeze({
  id: "opencode" as const,
  supportsNativeOutputSchema: false,
  defaultEnvVar: "OPENAI_API_KEY",
  ownedConfigKeys: Object.freeze(["xdgConfig", "approvalPolicy"]),

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatched(invocation, allowedEffects);
    assertOutsideReadRestrictionSupported(invocation, "opencode");

    const layout = createIsolatedHomeLayout(input.tempRootDir);
    const stage = invocation.stage ?? "execution";
    const resolvedTools = resolveToolsForHarness(
      invocation.allowedTools,
      "opencode",
    );
    const subset = buildHarnessManifestSubset({
      harness: "opencode",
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
      "xdg-config/opencode/manifest.json",
      JSON.stringify(subset, null, 2),
    );

    const mcpEntries = selectMcpServersForStage({
      servers: input.mcpServers,
      stage,
      mcpSecrets: input.mcpSecrets,
      allowInsecureLocalHttp: input.allowInsecureLocalHttp,
    });
    const mcpResult = writeMcpConfigForHarness({
      harness: "opencode",
      layout,
      entries: mcpEntries,
    });

    layout.writeFile(
      "xdg-config/opencode/opencode.json",
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          model: invocation.model,
          ...(Object.keys(mcpResult.serverMap).length > 0
            ? { mcp: mcpResult.serverMap }
            : {}),
        },
        null,
        2,
      ),
    );

    const args = ["run", "--format", "json", "--model", invocation.model];
    const schemaPromptSuffix =
      input.jsonSchema !== undefined
        ? `\n\n[output-schema-contract]\nReturn strictly valid JSON matching:\n${JSON.stringify(input.jsonSchema)}\n`
        : "";
    const env = buildIsolatedDriverEnv({
      baseEnv: input.baseEnv,
      layout,
      invocation,
      driverVars: invocation.trustedInputsOnly
        ? {
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
            OPENCODE_DISABLE_CLAUDE_CODE: "1",
            OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
          }
        : undefined,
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
      harness: "opencode" as const,
      transportKind: "process" as const,
      command: "opencode",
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
