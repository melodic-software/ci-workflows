/**
 * Zone 2 Codex CLI driver (`codex exec --json --output-schema ... --ephemeral --sandbox ...`)
 * with isolated `$CODEX_HOME/config.toml` (`0600`) and Anthropic model ID rejection.
 */

import { SecurityGuardError } from "#shared/kernel/index.ts";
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
import { formatCodexMcpToml, selectMcpServersForStage } from "../mcp-config.ts";
import type {
  HarnessDriver,
  PreparedHarnessInvocation,
  PrepareHarnessInput,
} from "../types.ts";

export const codexCliDriver: HarnessDriver = Object.freeze({
  id: "codex-cli" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "OPENAI_API_KEY",
  ownedConfigKeys: Object.freeze(["approval_policy", "ephemeral"]),

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    if (/^claude-/iu.test(invocation.model)) {
      throw new SecurityGuardError(
        "MODEL_HARNESS_MISMATCH",
        `codex-cli driver refuses Anthropic model "${invocation.model}"`,
      );
    }
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatched(invocation, allowedEffects);
    assertOutsideReadRestrictionSupported(invocation, "codex-cli");

    const layout = createIsolatedHomeLayout(input.tempRootDir);
    const stage = invocation.stage ?? "execution";
    const subset = buildHarnessManifestSubset({
      harness: "codex-cli",
      stage,
      model: invocation.model,
      maxTurns: invocation.maxTurns,
      allowedTools: resolveToolsForHarness(
        invocation.allowedTools,
        "codex-cli",
      ),
      allowedEffects,
      hasOutputSchema:
        input.jsonSchema !== undefined ||
        invocation.jsonSchemaPath !== undefined,
    });
    layout.writeFile(
      "codex-home/manifest.json",
      JSON.stringify(subset, null, 2),
    );

    const mcpEntries = selectMcpServersForStage({
      servers: input.mcpServers,
      stage,
      mcpSecrets: input.mcpSecrets,
      allowInsecureLocalHttp: input.allowInsecureLocalHttp,
    });
    const isWriteAllowed = allowedEffects.some(
      (effect) => effect !== "read-only",
    );
    const sandboxMode = isWriteAllowed ? "workspace-write" : "read-only";
    const tomlLines = [
      `model = ${JSON.stringify(invocation.model)}`,
      `approval_policy = "never"`,
      `sandbox_mode = ${JSON.stringify(sandboxMode)}`,
      ...(invocation.effort !== undefined
        ? [`model_reasoning_effort = ${JSON.stringify(invocation.effort)}`]
        : []),
      "",
      formatCodexMcpToml(mcpEntries),
    ];
    layout.writeFile("codex-home/config.toml", tomlLines.join("\n"));

    let schemaPath = invocation.jsonSchemaPath;
    if (schemaPath === undefined && input.jsonSchema !== undefined) {
      schemaPath = layout.writeFile(
        "codex-home/output-schema.json",
        JSON.stringify(input.jsonSchema, null, 2),
      );
    }

    const args = [
      "exec",
      "--json",
      "--ephemeral",
      "--sandbox",
      sandboxMode,
      "--model",
      invocation.model,
    ];
    if (schemaPath !== undefined) {
      args.push("--output-schema", schemaPath);
    }
    args.push("-");

    const env = buildIsolatedDriverEnv({
      baseEnv: input.baseEnv,
      layout,
      invocation,
      driverVars: {
        CODEX_HOME: layout.codexHome,
      },
    });

    const discloseLimits = buildStageDiscloseLimits({
      stage,
      maxTurns: false,
      timeoutMs: input.timeoutMs,
      startedAtMs: input.startedAtMs,
    });
    const stdinText =
      input.promptText +
      formatLimitsNotice(discloseLimits, invocation.maxTurns, { stage });

    return Object.freeze({
      harness: "codex-cli" as const,
      transportKind: "process" as const,
      command: "codex",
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
