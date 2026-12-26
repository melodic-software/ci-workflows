import fs from "node:fs";
import path from "node:path";

import { type AllowedEffect, SecurityGuardError } from "#shared/kernel/index.ts";

import { assertAllowedEffectsMatched } from "../../capabilities.ts";
import type { HarnessFailureClassificationPolicy } from "../../failure-classifier.ts";
import { parseAgentStream } from "../../stream-parser.ts";
import { buildStageLimits } from "../driver-common.ts";
import { buildIsolatedDriverEnv, createIsolatedHomeLayout } from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import type { HarnessDriver, PreparedHarnessInvocation, PrepareHarnessInput } from "../types.ts";
import { handleCodexEvent } from "./stream-codex.ts";

const CODEX_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: false,
  preferProblemsWhenApiErrorPresent: false,
});

const WORKSPACE_WRITE_EFFECTS: ReadonlySet<AllowedEffect> = new Set([
  "branch-push",
  "pull-request-write",
]);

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
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      "codex driver requires CODEX_AUTH_JSON to be a JSON object",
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
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    const stage = invocation.stage ?? "ad-hoc";
    assertAllowedEffectsMatched(invocation, allowedEffects);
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
        "--model",
        invocation.model,
        "--sandbox",
        sandboxMode,
        "--cd",
        invocation.workingDir,
      ];

      if (invocation.effort !== undefined) {
        args.push("--config", `model_reasoning_effort="${invocation.effort}"`);
      }

      if (input.jsonSchema !== undefined) {
        const schemaPath = layout.writeFile(
          "output-schema.json",
          JSON.stringify(input.jsonSchema, null, 2),
        );
        args.push("--output-schema", schemaPath);
      }

      args.push("-");

      const { discloseLimits, limitsNotice } = buildStageLimits(input, stage);
      const stdinText = input.promptText + limitsNotice;
      const codexHome = path.join(layout.homeDir, ".codex");
      fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });

      const materializesAuthFile =
        invocation.credential.authMode === "oauth-secret" &&
        invocation.credential.envVar.trim() === "CODEX_AUTH_JSON" &&
        invocation.credential.value.trim() !== "";
      if (materializesAuthFile) {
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
