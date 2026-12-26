import fs from "node:fs";
import path from "node:path";

import { type AllowedEffect, isPlainObject, SecurityGuardError } from "#shared/kernel/index.ts";

import { assertAllowedEffectsMatched } from "../../capabilities.ts";
import type { HarnessFailureClassificationPolicy } from "../../failure-classifier.ts";
import { parseAgentStream } from "../../stream-parser.ts";
import { buildStageLimits } from "../driver-common.ts";
import { buildIsolatedDriverEnv, createIsolatedHomeLayout } from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import type { HarnessDriver, PreparedHarnessInvocation, PrepareHarnessInput } from "../types.ts";
import { adaptSchemaForCodex, denormalizeCodexStructuredOutput } from "./schema-codex.ts";
import { handleCodexEvent } from "./stream-codex.ts";

const CODEX_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: false,
  preferProblemsWhenApiErrorPresent: false,
});

const WORKSPACE_WRITE_EFFECTS: ReadonlySet<AllowedEffect> = new Set([
  "branch-push",
  "pull-request-write",
]);

const CLAUDE_MODEL_PATTERN = /^(?:haiku|sonnet|opus|best|claude-)/iu;

const UNTRUSTED_CONTENT_STAGES: ReadonlySet<string> = new Set([
  "code-review",
  "security-review",
  "spec-verify",
  "merge-risk-classifier",
  "work-triage",
  "pull-request-unblocking",
]);

function buildCodexConfigToml(effort: string | undefined): string {
  const lines = ["project_doc_max_bytes = 0", 'web_search = "disabled"'];
  if (effort !== undefined && effort.trim() !== "") {
    lines.push(`model_reasoning_effort = ${JSON.stringify(effort.trim())}`);
  }
  lines.push(
    "",
    "[shell_environment_policy]",
    'inherit = "core"',
    'exclude = ["CODEX_AUTH_JSON", "CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]',
    "",
  );
  return lines.join("\n");
}

function assertCodexModelCompatible(model: string): void {
  const trimmed = model.trim();
  if (trimmed === "" || CLAUDE_MODEL_PATTERN.test(trimmed)) {
    throw new SecurityGuardError(
      "MODEL_INCOMPATIBLE",
      `codex driver refuses non-OpenAI model "${model}"`,
    );
  }
}

function assertCodexSupportedRestrictions(input: PrepareHarnessInput): void {
  const { invocation } = input;
  const unsupported: string[] = [];
  if (invocation.blockOutsideReads) {
    unsupported.push("blockOutsideReads");
  }
  if (invocation.tools !== undefined && invocation.tools.length > 0) {
    unsupported.push("tools");
  }
  if (invocation.allowedTools.length > 0) {
    unsupported.push("allowedTools");
  }
  if (invocation.disallowedTools !== undefined && invocation.disallowedTools.length > 0) {
    unsupported.push("disallowedTools");
  }
  if (invocation.sandbox.readOnlyPaths.length > 0) {
    unsupported.push("sandbox.readOnlyPaths");
  }
  if (invocation.sandbox.allowNetworkHosts.length > 0) {
    unsupported.push("sandbox.allowNetworkHosts");
  }
  if (input.mcpServers !== undefined && input.mcpServers.length > 0) {
    unsupported.push("mcpServers");
  }
  if (unsupported.length > 0) {
    throw new SecurityGuardError(
      "HARNESS_CAPABILITY_UNSUPPORTED",
      `codex driver cannot enforce requested restrictions: ${unsupported.join(", ")}`,
    );
  }
}

function resolveCodexSandboxMode(
  invocation: PrepareHarnessInput["invocation"],
  allowedEffects: readonly AllowedEffect[],
): "read-only" | "workspace-write" {
  if (invocation.permissionMode === "bypassPermissions") {
    throw new SecurityGuardError(
      "BYPASS_PERMISSIONS_FORBIDDEN",
      "codex driver refuses bypassPermissions",
    );
  }
  const allowsWorkspaceWrite = allowedEffects.some((effect) => WORKSPACE_WRITE_EFFECTS.has(effect));
  if (!allowsWorkspaceWrite || invocation.permissionMode === "read-only") {
    return "read-only";
  }
  return "workspace-write";
}

function validateCodexAuthJson(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      "codex driver requires CODEX_AUTH_JSON to be a valid JSON object",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      "codex driver requires CODEX_AUTH_JSON to be a JSON object",
    );
  }
  if (typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim() !== "") {
    throw new SecurityGuardError(
      "METERED_API_KEY_FORBIDDEN",
      "codex oauth-secret auth document must not contain OPENAI_API_KEY",
    );
  }
  if (
    !isPlainObject(parsed.tokens) ||
    typeof parsed.tokens.access_token !== "string" ||
    parsed.tokens.access_token.trim() === ""
  ) {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      "codex oauth-secret auth document requires a non-empty tokens.access_token",
    );
  }
  return JSON.stringify(parsed);
}

export const codexDriver: HarnessDriver = Object.freeze({
  id: "codex" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "CODEX_AUTH_JSON",
  ownedConfigKeys: Object.freeze(["model", "sandbox", "json", "output-schema"]),
  failureClassificationPolicy: CODEX_FAILURE_POLICY,
  parseStream(stdout: string, stdoutCut = false) {
    return parseAgentStream(stdout, stdoutCut, {
      harness: "codex",
      handleEvent: handleCodexEvent,
    });
  },
  normalizeStructuredOutput(rawOutput: unknown, originalSchema: Readonly<Record<string, unknown>>) {
    return denormalizeCodexStructuredOutput(rawOutput, originalSchema);
  },
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    const stage = invocation.stage ?? "ad-hoc";
    assertAllowedEffectsMatched(invocation, allowedEffects);
    assertCodexModelCompatible(invocation.model);
    assertCodexSupportedRestrictions(input);
    const sandboxMode = resolveCodexSandboxMode(invocation, allowedEffects);

    const layout = createIsolatedHomeLayout(input.tempRootDir);

    try {
      const manifestSubset = buildHarnessManifestSubset({
        harness: "codex",
        stage,
        model: invocation.model,
        maxTurns: invocation.maxTurns,
        allowedTools: invocation.allowedTools,
        allowedEffects,
        hasOutputSchema: input.jsonSchema !== undefined,
        pluginDirs: invocation.pluginDirs,
        skills: invocation.skills,
      });
      const manifestPath = layout.writeFile(
        "harness-manifest.json",
        JSON.stringify(manifestSubset, null, 2),
      );

      const args = [
        "exec",
        "--json",
        "--ephemeral",
        "--ignore-rules",
        "--strict-config",
        "--model",
        invocation.model,
        "--sandbox",
        sandboxMode,
        "--cd",
        invocation.workingDir,
      ];

      if (input.jsonSchema !== undefined) {
        const adaptedSchema = adaptSchemaForCodex(input.jsonSchema);
        const schemaPath = layout.writeFile(
          "output-schema.json",
          JSON.stringify(adaptedSchema, null, 2),
        );
        args.push("--output-schema", schemaPath);
      }

      args.push("-");

      const { discloseLimits, limitsNotice } = buildStageLimits(input, stage);
      const stdinText = input.promptText + limitsNotice;
      const codexHome = path.join(layout.homeDir, ".codex");
      fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      layout.writeFile(
        path.join("home", ".codex", "config.toml"),
        buildCodexConfigToml(invocation.effort),
      );

      const materializesAuthFile =
        invocation.credential.authMode === "oauth-secret" &&
        invocation.credential.envVar.trim() === "CODEX_AUTH_JSON" &&
        invocation.credential.value.trim() !== "";
      if (materializesAuthFile) {
        if (UNTRUSTED_CONTENT_STAGES.has(stage)) {
          throw new SecurityGuardError(
            "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
            `codex driver refuses oauth-secret auth.json on untrusted-content stage "${stage}" until sandboxed read-deny is supported`,
          );
        }
        const validatedAuth = validateCodexAuthJson(invocation.credential.value);
        layout.writeFile(path.join("home", ".codex", "auth.json"), validatedAuth);
      }

      const envInvocation = materializesAuthFile
        ? {
            ...invocation,
            credential: { ...invocation.credential, envVar: "", value: "" },
          }
        : invocation;
      const env = buildIsolatedDriverEnv({
        baseEnv: input.baseEnv,
        layout,
        invocation: envInvocation,
        driverVars: {
          AUTOMATION_HARNESS_MANIFEST: manifestPath,
          CODEX_HOME: codexHome,
        },
      });

      return Object.freeze({
        harness: "codex" as const,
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
    } catch (error) {
      layout.cleanup();
      throw error;
    }
  },
});
