import fs from "node:fs";
import path from "node:path";

import { type AllowedEffect, isPlainObject, SecurityGuardError } from "#shared/kernel/index.ts";

import type { HarnessFailureClassificationPolicy } from "../../failure-classifier.ts";
import { parseJsonLinesStream } from "../../stream-state.ts";
import {
  assertAllowedEffectsMatchedForTools,
  resolveToolsWithMap,
  TOOL_PROFILE_PERMISSIONS,
} from "../../tool-policy.ts";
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
  SHELL_VARIABLES,
} from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import {
  MACHINE_ENVIRONMENT_FILE,
  resolveRunnerRoot,
  runnerRootDenyRead,
} from "../runner-files.ts";
import type { HarnessDriver, PreparedHarnessInvocation, PrepareHarnessInput } from "../types.ts";
import { adaptSchemaForCodex, denormalizeCodexStructuredOutput } from "./schema-codex.ts";
import { handleCodexEvent, isCodexResultLine } from "./stream-codex.ts";

const CODEX_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: false,
  preferProblemsWhenApiErrorPresent: false,
});

const CLAUDE_MODEL_PATTERN = /^(?:haiku|sonnet|opus|best|claude-)/iu;

const TRUSTED_OAUTH_FILE_STAGES: ReadonlySet<string> = new Set(["work-implementation"]);

const PERMISSION_PROFILE = "automation";

const RUNNER_VARIABLES_OF_THE_SHELL: ReadonlySet<string> = new Set([
  "GITHUB_ACTIONS",
  "CI_REPOSITORY_VISIBILITY",
  "PLAYWRIGHT_BROWSERS_PATH",
]);

type CodexPermissionBase = ":read-only" | ":workspace";

// The network proxy refuses loopback, link-local and private destinations itself, also behind a public name. Azure's host agent has a public address.
// https://learn.chatgpt.com/docs/permissions#network-policy
function permissionProfileLines(base: CodexPermissionBase, hiddenFiles: readonly string[]) {
  const files = [
    ...(base === ":workspace" ? ['":slash_tmp" = "read"', '":tmpdir" = "read"'] : []),
    ...hiddenFiles.map((file) => `${JSON.stringify(file)} = "deny"`),
  ];
  const table = `permissions.${PERMISSION_PROFILE}`;
  return [
    "[features]",
    "network_proxy = true",
    "",
    `[${table}]`,
    `extends = "${base}"`,
    "",
    `[${table}.filesystem]`,
    ...files,
    "",
    `[${table}.network]`,
    "enabled = true",
    "",
    `[${table}.network.domains]`,
    '"*" = "allow"',
    '"168.63.129.16" = "deny"',
  ];
}

function buildCodexConfigToml(params: {
  readonly effort: string | undefined;
  readonly permissionBase: CodexPermissionBase;
  readonly hiddenFiles: readonly string[];
  readonly shellVariables: Readonly<Record<string, string>>;
}): string {
  const lines = ['web_search = "live"', `default_permissions = "${PERMISSION_PROFILE}"`];
  const effort = params.effort?.trim() ?? "";
  if (effort !== "") lines.push(`model_reasoning_effort = ${JSON.stringify(effort)}`);
  lines.push(
    "",
    ...permissionProfileLines(params.permissionBase, params.hiddenFiles),
    "",
    "[shell_environment_policy]",
    'inherit = "core"',
    'exclude = ["CODEX_AUTH_JSON", "CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]',
  );
  const settings = Object.entries(params.shellVariables).map(
    ([name, value]) => `${name} = ${JSON.stringify(value)}`,
  );
  if (settings.length > 0) lines.push("", "[shell_environment_policy.set]", ...settings);
  lines.push("");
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

function collectUnsupportedRestrictions(input: PrepareHarnessInput): readonly string[] {
  const { invocation } = input;
  const checks: readonly (readonly [boolean, string])[] = [
    [Boolean(invocation.blockOutsideReads), "blockOutsideReads"],
    [invocation.harnessSettings !== undefined, "harnessSettings"],
    [Boolean(invocation.tools?.length), "tools"],
    [invocation.allowedTools.length > 0, "allowedTools"],
    [Boolean(invocation.disallowedTools?.length), "disallowedTools"],
    [Boolean(invocation.pluginDirs?.length), "pluginDirs"],
    [Boolean(invocation.skills?.length), "skills"],
    [invocation.sandbox.readOnlyPaths.length > 0, "sandbox.readOnlyPaths"],
    [Boolean(input.mcpServers?.length), "mcpServers"],
    [invocation.toolProfile === "readonly-research", "toolProfile=readonly-research"],
  ];
  return checks.filter(([failed]) => failed).map(([, name]) => name);
}

function assertCodexSupportedRestrictions(input: PrepareHarnessInput): void {
  const unsupported = collectUnsupportedRestrictions(input);
  if (unsupported.length > 0) {
    throw new SecurityGuardError(
      "HARNESS_CAPABILITY_UNSUPPORTED",
      `codex driver cannot enforce requested restrictions: ${unsupported.join(", ")}`,
    );
  }
}

function resolveCodexPermissionBase(
  invocation: PrepareHarnessInput["invocation"],
  allowedEffects: readonly AllowedEffect[],
): CodexPermissionBase {
  if (invocation.permissionMode === "bypassPermissions") {
    throw new SecurityGuardError(
      "BYPASS_PERMISSIONS_FORBIDDEN",
      "codex driver refuses bypassPermissions",
    );
  }
  if (
    invocation.toolProfile === "readonly-inspect" ||
    invocation.toolProfile === "readonly-verify"
  ) {
    return ":read-only";
  }
  const allowsWorkspaceWrite = allowedEffects.some((effect) => WORKSPACE_WRITE_EFFECTS.has(effect));
  if (!allowsWorkspaceWrite || invocation.permissionMode === "read-only") {
    return ":read-only";
  }
  return ":workspace";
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
  const sanitizedTokens: Record<string, unknown> = { ...parsed.tokens, refresh_token: "" };
  return JSON.stringify({ ...parsed, tokens: sanitizedTokens });
}

function prepareCodexCredential(
  invocation: PrepareHarnessInput["invocation"],
  stage: string,
  layout: ReturnType<typeof createIsolatedHomeLayout>,
): {
  readonly envInvocation: PrepareHarnessInput["invocation"];
  readonly extraDriverVars: Readonly<Record<string, string>>;
  readonly loginFile?: string | undefined;
} {
  const { credential } = invocation;
  const trimmedValue = credential.value.trim();
  const isOauthJson =
    credential.authMode === "oauth-secret" &&
    credential.envVar.trim() === "CODEX_AUTH_JSON" &&
    trimmedValue !== "";
  if (isOauthJson) {
    const canonicalStage = stage.trim().toLowerCase();
    if (!TRUSTED_OAUTH_FILE_STAGES.has(canonicalStage)) {
      throw new SecurityGuardError(
        "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
        `codex driver refuses oauth-secret auth.json on stage "${stage}" (allowlist: ${[...TRUSTED_OAUTH_FILE_STAGES].join(", ")})`,
      );
    }
    const validatedAuth = validateCodexAuthJson(credential.value);
    const loginFile = layout.writeFile(path.join("home", ".codex", "auth.json"), validatedAuth);
    return {
      envInvocation: { ...invocation, credential: { ...credential, envVar: "", value: "" } },
      extraDriverVars: {},
      loginFile,
    };
  }
  if (credential.authMode === "metered-api-key" && trimmedValue !== "") {
    return {
      envInvocation: { ...invocation, credential: { ...credential, envVar: "", value: "" } },
      extraDriverVars: { CODEX_API_KEY: trimmedValue },
    };
  }
  return { envInvocation: invocation, extraDriverVars: {} };
}

export const codexDriver: HarnessDriver = Object.freeze({
  id: "codex" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "CODEX_AUTH_JSON",
  ownedConfigKeys: Object.freeze(["model", "sandbox", "json", "output-schema"]),
  failureClassificationPolicy: CODEX_FAILURE_POLICY,
  mutatingTools: Object.freeze([]),
  resolveTools(requestedTools: readonly string[]): readonly string[] {
    return resolveToolsWithMap(requestedTools);
  },
  parseStream(stdout: string, stdoutCut = false, resultKept = false) {
    return parseJsonLinesStream(stdout, stdoutCut && !resultKept, {
      harness: "codex",
      handleEvent: handleCodexEvent,
    });
  },
  isResultLine: isCodexResultLine,
  normalizeStructuredOutput(rawOutput: unknown, originalSchema: Readonly<Record<string, unknown>>) {
    return denormalizeCodexStructuredOutput(rawOutput, originalSchema);
  },
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    const stage = invocation.stage ?? "ad-hoc";
    assertAllowedEffectsMatchedForTools(invocation, allowedEffects);
    assertHostedRunnerOnly("codex", input);
    assertCodexModelCompatible(invocation.model);
    assertCodexSupportedRestrictions(input);
    const permissionBase = resolveCodexPermissionBase(invocation, allowedEffects);

    const layout = createIsolatedHomeLayout(input.tempRootDir ?? harnessTempBase());

    try {
      const manifestAllowedTools =
        invocation.toolProfile !== undefined && invocation.allowedTools.length === 0
          ? TOOL_PROFILE_PERMISSIONS[invocation.toolProfile].allow
          : invocation.allowedTools;
      const manifestSubset = buildHarnessManifestSubset({
        harness: "codex",
        stage,
        model: invocation.model,
        maxTurns: invocation.maxTurns,
        allowedTools: manifestAllowedTools,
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

      const { discloseLimits, limitsNotice } = buildStageLimits(input, stage, { maxTurns: false });
      const stdinText = input.promptText + limitsNotice;
      const codexHome = path.join(layout.homeDir, ".codex");
      fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      const { envInvocation, extraDriverVars, loginFile } = prepareCodexCredential(
        invocation,
        stage,
        layout,
      );
      const deadlineEpochMs =
        discloseLimits.deadlineAt === undefined
          ? Number.NaN
          : Date.parse(discloseLimits.deadlineAt);
      const deadlineVariable: Readonly<Record<string, string>> = Number.isFinite(deadlineEpochMs)
        ? { AUTOMATION_DEADLINE_EPOCH_MS: String(deadlineEpochMs) }
        : {};
      const env = buildIsolatedDriverEnv({
        baseEnv: input.baseEnv,
        layout,
        invocation: envInvocation,
        driverVars: {
          AUTOMATION_HARNESS_MANIFEST: manifestPath,
          ...deadlineVariable,
          CODEX_HOME: codexHome,
          ...extraDriverVars,
        },
      });

      const { shellPath, standardsDir } = invocation;
      layout.writeFile(
        path.join("home", ".codex", "config.toml"),
        buildCodexConfigToml({
          effort: invocation.effort,
          permissionBase,
          hiddenFiles: [
            ...(loginFile === undefined ? [] : [loginFile]),
            MACHINE_ENVIRONMENT_FILE,
            ...runnerRootDenyRead(resolveRunnerRoot("codex", input.runnerInstallRoot)),
          ],
          shellVariables: {
            ...deadlineVariable,
            ...SHELL_VARIABLES,
            ...Object.fromEntries(
              Object.entries(env).filter(([name]) => RUNNER_VARIABLES_OF_THE_SHELL.has(name)),
            ),
            ...(shellPath === undefined ? {} : { PATH: `${shellPath}:${env.PATH ?? ""}` }),
            ...(standardsDir === undefined ? {} : standardsVariables(standardsDir)),
          },
        }),
      );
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
