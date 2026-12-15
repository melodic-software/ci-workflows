/**
 * Agent adapter resolution and invocation subcommands for `run-factory-core`.
 * Uses declarative provider metadata from `@factory/core` (`PROVIDER_CATALOG`) so
 * adding a provider requires zero `if`/`case` ladders here.
 */

import process from "node:process";

import {
  claudeHostProblem,
  DEFAULT_FACTORY_CONFIG,
  getProviderMetadata,
  resolveAgentAdapter,
  resolveProviderCredentialBinding,
  resolveRunnerCredentialValue,
  resolveStageAdapterConfig,
} from "#factory-core";
import {
  DEFAULT_MAX_TURNS,
  formatAdapterResult,
  parseCommandArray,
  readInvokePayload,
} from "./adapter-payload.mjs";
import {
  assertTrustedCustomCommandBinary,
  loadWorkspaceConfig,
  readOptionalPayload,
} from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleResolveAdapter(ctx) {
  const { workspaceDir, configPath, stage, allowWorkspaceOverride } = ctx;
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const config = allowWorkspaceOverride
    ? loadWorkspaceConfig(workspaceDir, configPath, {
        promoteStaleVerifiers: Boolean(
          ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
        ),
      }).config
    : DEFAULT_FACTORY_CONFIG;
  const stageKey =
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : stage;
  const rawAdapter =
    typeof payload.adapter === "string" && payload.adapter.trim() !== ""
      ? payload.adapter.trim()
      : (process.env.FACTORY_ADAPTER ?? "").trim();
  const overrideCommand = parseCommandArray(
    payload.adapterCommand !== undefined && payload.adapterCommand !== ""
      ? payload.adapterCommand
      : process.env.FACTORY_ADAPTER_COMMAND,
  );

  let resolved;
  if (rawAdapter) {
    const meta = getProviderMetadata(rawAdapter);
    const fallbackStageCmd = allowWorkspaceOverride
      ? config.routing.stages[stageKey]?.command
      : undefined;
    const effectiveCommand = overrideCommand ?? fallbackStageCmd;
    if (
      meta.requiresCommand &&
      (!effectiveCommand || effectiveCommand.length === 0)
    ) {
      throw new Error(
        `${meta.id} adapter requires a non-empty "adapter-command" JSON array`,
      );
    }
    resolved = {
      providerId: meta.id,
      credentialEnvVar: meta.credentialEnvVar,
      ...(effectiveCommand ? { command: effectiveCommand } : {}),
    };
  } else {
    resolved = resolveStageAdapterConfig(config, stageKey);
    if (overrideCommand) {
      resolved = { ...resolved, command: overrideCommand };
    }
  }

  const resolvedMeta = getProviderMetadata(resolved.providerId);
  if (
    !allowWorkspaceOverride &&
    resolvedMeta.requiresCommand &&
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
  const payload = readInvokePayload(ctx);
  const meta = getProviderMetadata(String(payload.providerId ?? "claude"));
  const providerId = meta.id;
  const command = parseCommandArray(payload.command);

  if (
    meta.requiresCommand &&
    command &&
    command.length > 0 &&
    (payload.trustedPromptsOnly === true ||
      ctx.allowWorkspaceOverride === false)
  ) {
    assertTrustedCustomCommandBinary(command, ctx.workspaceDir);
  }

  const binding = resolveProviderCredentialBinding(
    providerId,
    typeof payload.credentialKind === "string"
      ? payload.credentialKind
      : undefined,
  );
  const credentialEnvVar =
    typeof payload.credentialEnvVar === "string" &&
    payload.credentialEnvVar !== ""
      ? payload.credentialEnvVar
      : binding.envVar;
  const secretName =
    typeof payload.secretName === "string" && payload.secretName !== ""
      ? payload.secretName
      : binding.secretName;
  const credentialValue = resolveRunnerCredentialValue(providerId, process.env);
  const model =
    typeof payload.model === "string" && payload.model.trim() !== ""
      ? payload.model.trim()
      : "";

  if (meta.requiresCredential && credentialValue.trim() === "") {
    return formatAdapterResult({
      resultJson: {
        ok: false,
        providerId,
        code: "auth",
        message: `missing required credential ${credentialEnvVar} for ${providerId} adapter`,
      },
      outcome: "failure",
      laneClass: "auth",
      laneModels: model,
      credential: secretName,
    });
  }

  const hostCheck =
    ctx.claudePreflight ??
    (process.env.GITHUB_ACTIONS === "true" ? claudeHostProblem : undefined);
  const hostProblem =
    providerId === "claude" && hostCheck !== undefined
      ? hostCheck(
          typeof payload.binary === "string" && payload.binary !== ""
            ? payload.binary
            : "claude",
        )
      : undefined;
  if (hostProblem !== undefined) {
    return formatAdapterResult({
      resultJson: { ok: false, providerId, ...hostProblem },
      outcome: "failure",
      laneClass: hostProblem.code,
      laneModels: model,
      credential: secretName,
    });
  }

  const timeoutMs =
    typeof payload.timeoutMs === "number" &&
    Number.isFinite(payload.timeoutMs) &&
    payload.timeoutMs > 0
      ? payload.timeoutMs
      : undefined;

  /** @type {import("#factory-core/adapters/pipeline-types").AgentTelemetryRecord | undefined} */
  let telemetryRecord;
  const adapter = resolveAgentAdapter({
    providerId,
    ...(command && command.length > 0 ? { command } : {}),
    ...(typeof payload.binary === "string" && payload.binary !== ""
      ? { binary: payload.binary }
      : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(payload.otelReceiver === true ? { enableOtlpReceiver: true } : {}),
    ...(typeof payload.lane === "string" && payload.lane !== ""
      ? { lane: payload.lane }
      : {}),
    ...(typeof payload.role === "string" && payload.role !== ""
      ? { role: payload.role }
      : {}),
    onTelemetry: (record) => {
      telemetryRecord = record;
    },
    ...(ctx.runProcess !== undefined ? { runProcess: ctx.runProcess } : {}),
  });

  const maxTurns = Number(payload.maxTurns ?? DEFAULT_MAX_TURNS);
  const workingDir = String(payload.workingDir ?? ctx.workspaceDir);
  const tools = Array.isArray(payload.tools)
    ? payload.tools.filter((t) => typeof t === "string" && t !== "")
    : [];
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
  const sandboxMode =
    payload.sandboxMode === "external" || payload.sandboxMode === "bwrap"
      ? payload.sandboxMode
      : meta.defaultSandboxMode;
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
    payload.effort === "xhigh" ||
    payload.effort === "max"
      ? { effort: payload.effort }
      : {}),
    maxTurns:
      Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : DEFAULT_MAX_TURNS,
    ...(tools.length > 0 ? { tools } : {}),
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

  const artifacts = telemetryRecord?.artifacts;
  const modelsUsed = artifacts?.modelsUsed ?? [];
  const laneModels = modelsUsed.length > 0 ? modelsUsed.join(",") : model;
  const executionFile =
    artifacts?.executionFilePath ??
    (res.ok ? (res.value.executionFilePath ?? res.value.transcriptPath) : "");
  const executionFileClean = Boolean(
    artifacts?.executionFileClean ??
      (res.ok ? (res.value.executionFileClean ?? true) : false),
  );
  const otelFile =
    artifacts?.otelFile ?? (res.ok ? (res.value.otelFile ?? "") : "");
  const logFile =
    artifacts?.logFile ?? (res.ok ? (res.value.logFile ?? "") : "");
  const laneResets =
    artifacts?.resetsAt ?? (res.ok ? (res.value.resetsAt ?? "") : "");

  if (res.ok) {
    return formatAdapterResult({
      resultJson: {
        ok: true,
        providerId,
        turnsUsed: res.value.turnsUsed,
        usage: res.value.usage,
        transcriptPath: res.value.transcriptPath,
        executionFilePath: executionFile,
        otelFile,
        logFile,
        structuredOutputPath: res.value.structuredOutputPath ?? "",
      },
      outcome: "success",
      laneResets,
      laneTurns: res.value.turnsUsed,
      laneModels,
      credential: secretName,
      executionFile,
      executionFileClean,
      otelFile,
      logFile,
      structuredOutputFile: res.value.structuredOutputPath ?? "",
    });
  }

  const handoffReason = telemetryRecord?.handoffReason ?? "";
  return formatAdapterResult({
    resultJson: {
      ok: false,
      providerId,
      code: res.error.code,
      message: res.error.message,
    },
    outcome: "failure",
    laneClass: res.error.code,
    handoff: Boolean(payload.fallbackReady) && handoffReason !== "",
    handoffReason,
    laneResets,
    laneTurns: telemetryRecord?.turnsUsed ?? 0,
    laneModels,
    credential: secretName,
    executionFile,
    executionFileClean,
    otelFile,
    logFile,
  });
}

export const ADAPTER_SYNC_COMMANDS = [
  ["resolve-adapter", handleResolveAdapter],
];

export const ADAPTER_ASYNC_COMMANDS = [
  ["invoke-agent-adapter", handleInvokeAgentAdapter],
];
