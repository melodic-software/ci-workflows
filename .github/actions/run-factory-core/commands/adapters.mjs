/**
 * Agent adapter resolution and invocation subcommands for `run-factory-core`.
 */

import process from "node:process";

import {
  DEFAULT_FACTORY_CONFIG,
  PROVIDER_CREDENTIAL_ENV,
  resolveAgentAdapter,
  resolveStageAdapterConfig,
  SUPPORTED_PROVIDERS,
} from "../../../../packages/factory-core/src/index.mjs";
import {
  assertTrustedCustomCommandBinary,
  loadWorkspaceConfig,
  readOptionalPayload,
  readPayload,
} from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleResolveAdapter(ctx) {
  const { workspaceDir, configPath, stage, allowWorkspaceOverride } = ctx;
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const config = allowWorkspaceOverride
    ? loadWorkspaceConfig(workspaceDir, configPath).config
    : DEFAULT_FACTORY_CONFIG;
  const stageKey =
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : stage;
  const overrideAdapter =
    typeof payload.adapter === "string" && payload.adapter.trim() !== ""
      ? payload.adapter.trim()
      : "";
  let overrideCommand;
  if (
    typeof payload.adapterCommand === "string" &&
    payload.adapterCommand.trim() !== ""
  ) {
    const parsedCmd = JSON.parse(payload.adapterCommand);
    if (
      !Array.isArray(parsedCmd) ||
      parsedCmd.length === 0 ||
      parsedCmd.some((p) => typeof p !== "string" || p.trim() === "")
    ) {
      throw new Error(
        "adapter-command must be a JSON array of non-empty strings",
      );
    }
    overrideCommand = parsedCmd;
  } else if (
    Array.isArray(payload.adapterCommand) &&
    payload.adapterCommand.length > 0
  ) {
    overrideCommand = payload.adapterCommand;
  }

  let resolved;
  if (overrideAdapter) {
    if (!SUPPORTED_PROVIDERS.includes(/** @type {any} */ (overrideAdapter))) {
      throw new Error(
        `unsupported adapter "${overrideAdapter}"; supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
      );
    }
    const fallbackStageCmd = allowWorkspaceOverride
      ? config.routing.stages[stageKey]?.command
      : undefined;
    const effectiveCommand = overrideCommand ?? fallbackStageCmd;
    if (
      overrideAdapter === "custom-command" &&
      (!effectiveCommand || effectiveCommand.length === 0)
    ) {
      throw new Error(
        'custom-command adapter requires a non-empty "adapter-command" JSON array',
      );
    }
    resolved = {
      providerId: /** @type {any} */ (overrideAdapter),
      credentialEnvVar:
        PROVIDER_CREDENTIAL_ENV[/** @type {any} */ (overrideAdapter)],
      ...(effectiveCommand ? { command: effectiveCommand } : {}),
    };
  } else {
    resolved = resolveStageAdapterConfig(config, stageKey);
    if (overrideCommand) {
      resolved = { ...resolved, command: overrideCommand };
    }
  }

  if (
    !allowWorkspaceOverride &&
    resolved.providerId === "custom-command" &&
    resolved.command
  ) {
    assertTrustedCustomCommandBinary(resolved.command, workspaceDir);
  }

  return {
    outputs: {
      "result-json": JSON.stringify(resolved),
      adapter: String(resolved.providerId),
      "adapter-command": resolved.command
        ? JSON.stringify(resolved.command)
        : "",
      "adapter-credential-env": String(resolved.credentialEnvVar),
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
async function handleInvokeAgentAdapter(ctx) {
  const payload = readPayload(ctx.payloadFile ?? "", ctx.payload);
  const providerId =
    /** @type {import("../../../../packages/factory-core/src/shared/types.js").AgentProviderId} */ (
      String(payload.providerId ?? "claude")
    );
  const command = Array.isArray(payload.command)
    ? payload.command.filter((p) => typeof p === "string" && p.trim() !== "")
    : undefined;
  if (
    providerId === "custom-command" &&
    command &&
    command.length > 0 &&
    (payload.trustedPromptsOnly === true ||
      ctx.allowWorkspaceOverride === false)
  ) {
    assertTrustedCustomCommandBinary(command, ctx.workspaceDir);
  }
  const timeoutMs =
    typeof payload.timeoutMs === "number" &&
    Number.isFinite(payload.timeoutMs) &&
    payload.timeoutMs > 0
      ? payload.timeoutMs
      : undefined;
  const adapter = resolveAgentAdapter({
    providerId,
    ...(command && command.length > 0 ? { command } : {}),
    ...(typeof payload.binary === "string" && payload.binary !== ""
      ? { binary: payload.binary }
      : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(ctx.runProcess !== undefined ? { runProcess: ctx.runProcess } : {}),
  });

  const credentialEnvVar =
    typeof payload.credentialEnvVar === "string" &&
    payload.credentialEnvVar !== ""
      ? payload.credentialEnvVar
      : PROVIDER_CREDENTIAL_ENV[providerId];
  const secretName =
    typeof payload.secretName === "string" && payload.secretName !== ""
      ? payload.secretName
      : credentialEnvVar;
  const credentialValue =
    providerId === "codex"
      ? (process.env.FACTORY_OPENAI_CREDENTIAL ??
        process.env.FACTORY_AGENT_CREDENTIAL ??
        "")
      : providerId === "gemini"
        ? (process.env.FACTORY_GEMINI_CREDENTIAL ??
          process.env.FACTORY_AGENT_CREDENTIAL ??
          "")
        : providerId === "custom-command"
          ? (process.env.FACTORY_CUSTOM_CREDENTIAL ??
            process.env.FACTORY_AGENT_CREDENTIAL ??
            "")
          : (process.env.FACTORY_CLAUDE_CREDENTIAL ??
            process.env.FACTORY_AGENT_CREDENTIAL ??
            "");

  const model =
    typeof payload.model === "string" && payload.model.trim() !== ""
      ? payload.model.trim()
      : "";
  if (providerId !== "custom-command" && credentialValue.trim() === "") {
    return {
      outputs: {
        "result-json": JSON.stringify({
          ok: false,
          providerId,
          code: "auth",
          message: `missing required credential ${credentialEnvVar} for ${providerId} adapter`,
        }),
        outcome: "failure",
        "lane-class": "auth",
        handoff: "false",
        "handoff-reason": "",
        "lane-turns": "0",
        "lane-models": model,
        credential: secretName,
        "execution-file": "",
        "execution-file-clean": "false",
        "structured-output-file": "",
      },
      summaryMarkdown: "",
    };
  }

  const maxTurns = Number(payload.maxTurns ?? 25);
  const workingDir = String(payload.workingDir ?? ctx.workspaceDir);
  const allowedTools = Array.isArray(payload.allowedTools)
    ? payload.allowedTools.filter((t) => typeof t === "string" && t !== "")
    : [];
  const disallowedTools = Array.isArray(payload.disallowedTools)
    ? payload.disallowedTools.filter((t) => typeof t === "string" && t !== "")
    : [];
  const permissionMode =
    typeof payload.permissionMode === "string" && payload.permissionMode !== ""
      ? payload.permissionMode
      : undefined;
  const sandboxMode = payload.sandboxMode === "external" ? "external" : "bwrap";
  const traceparent =
    typeof payload.traceparent === "string" && payload.traceparent !== ""
      ? payload.traceparent
      : `00-${"0".repeat(32)}-${"1".repeat(16)}-01`;

  const res = await adapter.invoke({
    promptPath: String(payload.promptPath ?? ""),
    ...(typeof payload.jsonSchemaPath === "string" &&
    payload.jsonSchemaPath !== ""
      ? { jsonSchemaPath: payload.jsonSchemaPath }
      : {}),
    workingDir,
    model,
    ...(payload.effort === "low" ||
    payload.effort === "medium" ||
    payload.effort === "high" ||
    payload.effort === "max"
      ? { effort: payload.effort }
      : {}),
    maxTurns: Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : 25,
    allowedTools,
    ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    sandbox: {
      workspaceDir: workingDir,
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: sandboxMode,
    },
    traceparent,
    credential: {
      envVar: credentialEnvVar,
      secretName,
      value: credentialValue,
    },
  });

  if (res.ok) {
    return {
      outputs: {
        "result-json": JSON.stringify({
          ok: true,
          providerId,
          turnsUsed: res.value.turnsUsed,
          usage: res.value.usage,
          transcriptPath: res.value.transcriptPath,
          structuredOutputPath: res.value.structuredOutputPath ?? "",
        }),
        outcome: "success",
        "lane-class": "",
        handoff: "false",
        "handoff-reason": "",
        "lane-turns": String(res.value.turnsUsed),
        "lane-models": model,
        credential: secretName,
        "execution-file": res.value.transcriptPath,
        "execution-file-clean": "true",
        "structured-output-file": res.value.structuredOutputPath ?? "",
      },
      summaryMarkdown: "",
    };
  }

  const handoffReason =
    res.error.code === "credit-stop"
      ? "credit-stop"
      : res.error.code === "rate-limit"
        ? "limit-stop"
        : res.error.code === "auth"
          ? "auth"
          : "";
  const shouldHandoff = Boolean(payload.fallbackReady) && handoffReason !== "";
  return {
    outputs: {
      "result-json": JSON.stringify({
        ok: false,
        providerId,
        code: res.error.code,
        message: res.error.message,
      }),
      outcome: "failure",
      "lane-class": res.error.code,
      handoff: String(shouldHandoff),
      "handoff-reason": handoffReason,
      "lane-turns": "0",
      "lane-models": model,
      credential: secretName,
      "execution-file": "",
      "execution-file-clean": "false",
      "structured-output-file": "",
    },
    summaryMarkdown: "",
  };
}

export const ADAPTER_SYNC_COMMANDS = [
  ["resolve-adapter", handleResolveAdapter],
];

export const ADAPTER_ASYNC_COMMANDS = [
  ["invoke-agent-adapter", handleInvokeAgentAdapter],
];
