/**
 * Agent adapter resolution and invocation subcommands for `run-automation-core`.
 */

import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { inferAgentEffectsForStage } from "#automation-core";
import {
  createAgentPipeline,
  createProcessTransport,
  type ExecutionTransport,
  getHarnessDriver,
  getProviderMetadata,
  resolveStageAdapterConfig,
} from "#automation-core/agent-execution";
import { normalizeStageKey } from "#automation-core/config";
import { loadAdapterCredential } from "./adapter-credential.ts";
import {
  DEFAULT_MAX_TURNS,
  formatAdapterResult,
  inferWorkTypeForStage,
  parseAllowedEffects,
  parseCapabilityTier,
  parseCommandArray,
  parseEffortLevel,
  readInvokePayload,
  resolveJudgeProvenance,
  toStringArray,
} from "./adapter-payload.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readOptionalPayload } from "./shared.ts";
import {
  assertTrustedCustomCommandBinary,
  assertTrustedRunBinaries,
  pluginDirsForRun,
  runsTrustedOnly,
} from "./trusted-inputs.ts";
import * as legLog from "./zero-turn-log.ts";

function resolveTransportOverride(
  ctx: CommandExecutionContext,
  providerId: string,
  command: readonly string[] | undefined,
  binary: unknown,
): ExecutionTransport | undefined {
  if (providerId === "custom-command" && command && command.length > 0) {
    const base = createProcessTransport(ctx.runProcess);
    const [bin, ...prefixArgs] = command;
    return {
      kind: "process",
      execute: (request) =>
        base.execute({
          ...request,
          command: bin ?? request.command,
          args: [...prefixArgs, ...(request.args ?? [])],
        }),
    };
  }
  if (typeof binary === "string" && binary.trim() !== "") {
    const base = createProcessTransport(ctx.runProcess);
    const overrideBin = binary.trim();
    return {
      kind: "process",
      execute: (request) =>
        base.execute({
          ...request,
          command: overrideBin,
        }),
    };
  }
  return undefined;
}

function handleResolveAdapter(ctx: CommandExecutionContext): CommandResult {
  const { workspaceDir, stage, allowWorkspaceOverride } = ctx;
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const rawStageKey =
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : stage;
  const stageKey = rawStageKey ? normalizeStageKey(rawStageKey) : "";
  const rawProvider =
    typeof payload.provider === "string" && payload.provider.trim() !== ""
      ? payload.provider.trim()
      : (process.env.AUTOMATION_PROVIDER ?? "").trim();
  const overrideCommand = parseCommandArray(
    payload.adapterCommand !== undefined && payload.adapterCommand !== ""
      ? payload.adapterCommand
      : process.env.AUTOMATION_ADAPTER_COMMAND,
  );

  const stageExec = config.execution.stages[stageKey];
  const stageResolved = rawProvider
    ? undefined
    : resolveStageAdapterConfig({ config, stage: stageKey });
  const providerInput =
    rawProvider || stageResolved?.provider || config.execution.defaultHarness;
  const meta = getProviderMetadata(providerInput);
  const harness =
    stageExec?.harness ?? stageResolved?.harness ?? meta.defaultHarness;
  const effectiveCommand =
    overrideCommand ??
    (allowWorkspaceOverride ? stageExec?.command : undefined);

  if (
    meta.id === "custom-command" &&
    (!effectiveCommand || effectiveCommand.length === 0)
  ) {
    throw new Error(
      `${meta.id} adapter requires a non-empty "adapter-command" JSON array${
        allowWorkspaceOverride
          ? ""
          : "; workspace config commands are ignored when allow-workspace-override is false, so set trusted-prompts-only to false or pass an adapter-command input where the calling workflow accepts one"
      }`,
    );
  }
  if (
    !allowWorkspaceOverride &&
    meta.id === "custom-command" &&
    effectiveCommand
  ) {
    assertTrustedCustomCommandBinary(
      effectiveCommand,
      workspaceDir,
      workspaceDir,
    );
  }

  const resolved = {
    providerId: rawProvider || meta.id,
    harness,
    credentialEnvVar: meta.defaultEnvVar,
    ...(effectiveCommand ? { command: effectiveCommand } : {}),
  };

  return {
    outputs: {
      "result-json": JSON.stringify(resolved),
      provider: String(resolved.providerId),
      harness: String(resolved.harness),
      "adapter-command": resolved.command
        ? JSON.stringify(resolved.command)
        : "",
      "provider-credential-env": String(resolved.credentialEnvVar),
    },
    summaryMarkdown: "",
  };
}

async function handleInvokeAgentAdapter(
  ctx: CommandExecutionContext,
): Promise<CommandResult> {
  const payload = readInvokePayload(ctx);
  const meta = getProviderMetadata(String(payload.providerId ?? "claude"));
  const harnessInput =
    typeof payload.harness === "string" && payload.harness.trim() !== ""
      ? payload.harness.trim()
      : meta.id;
  const driver = getHarnessDriver(harnessInput);
  const command = parseCommandArray(payload.command);
  const trustedInputsOnly = runsTrustedOnly(ctx, payload);
  const workingDir = String(payload.workingDir ?? ctx.workspaceDir);
  const customCommand = meta.id === "custom-command" ? command : undefined;
  assertTrustedRunBinaries(ctx, payload, customCommand, workingDir);

  const model =
    typeof payload.model === "string" && payload.model.trim() !== ""
      ? payload.model.trim()
      : "";
  const credResult = await loadAdapterCredential({
    providerId: meta.id,
    harnessId: driver.id,
    defaultAuthMode: meta.defaultAuthMode,
    credentialKind: payload.credentialKind,
    explicitEnvVar: payload.credentialEnvVar,
    explicitSecretName: payload.secretName,
    model,
    env: process.env,
  });
  if (!credResult.ok) {
    return credResult.failureResult;
  }
  const effectiveCredential = credResult.credential;

  const stageName = normalizeStageKey(
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : ctx.stage || "execution",
  );
  const maxTurns = Number(payload.maxTurns ?? DEFAULT_MAX_TURNS);
  const tools = toStringArray(payload.tools);
  const allowedTools = toStringArray(payload.allowedTools);
  const disallowedTools = toStringArray(payload.disallowedTools);
  const pluginDirs = pluginDirsForRun(ctx, payload, workingDir);
  const permissionMode =
    typeof payload.permissionMode === "string" && payload.permissionMode !== ""
      ? payload.permissionMode
      : undefined;
  const effort = parseEffortLevel(payload.effort);
  const timeoutMs =
    typeof payload.timeoutMs === "number" &&
    Number.isFinite(payload.timeoutMs) &&
    payload.timeoutMs > 0
      ? payload.timeoutMs
      : undefined;
  const sandboxMode: "bwrap" | "external" =
    payload.sandboxMode === "external" || payload.sandbox === false
      ? "external"
      : "bwrap";
  const blockOutsideReads = payload.blockOutsideReads === true;
  const allowNetworkHosts = Array.isArray(payload.allowNetworkHosts)
    ? toStringArray(payload.allowNetworkHosts)
    : meta.id === "openai"
      ? ["api.openai.com"]
      : meta.id === "google"
        ? ["generativelanguage.googleapis.com"]
        : [];
  const traceparent =
    typeof payload.traceparent === "string" && payload.traceparent !== ""
      ? payload.traceparent
      : `00-${"0".repeat(32)}-${"1".repeat(16)}-01`;
  const runId =
    typeof payload.runId === "string" && payload.runId.trim() !== ""
      ? payload.runId.trim()
      : `run-${Date.now()}-${process.pid}`;
  const baseTmp =
    process.env.RUNNER_TEMP && process.env.RUNNER_TEMP.trim() !== ""
      ? process.env.RUNNER_TEMP.trim()
      : os.tmpdir();
  const outputDir =
    typeof payload.outputDir === "string" && payload.outputDir.trim() !== ""
      ? payload.outputDir.trim()
      : path.join(baseTmp, `automation-adapter-${runId}-${process.pid}`);
  mkdirSync(outputDir, { recursive: true });

  const customTransport = resolveTransportOverride(
    ctx,
    meta.id,
    command,
    payload.binary,
  );
  const promptPath = String(payload.promptPath ?? "");
  const jsonSchemaPath =
    typeof payload.jsonSchemaPath === "string" && payload.jsonSchemaPath !== ""
      ? payload.jsonSchemaPath
      : undefined;
  const judgeProvenance = resolveJudgeProvenance({
    stage: stageName,
    model: model || meta.defaultHarness,
    promptPath,
    ...(jsonSchemaPath !== undefined ? { jsonSchemaPath } : {}),
    explicitCatalogSha: payload.catalogSha,
    explicitRubricHash: payload.rubricHash,
  });
  const pipeline = createAgentPipeline({
    ...(ctx.runProcess !== undefined
      ? { processExecutor: ctx.runProcess }
      : {}),
  });
  const allowedEffects =
    parseAllowedEffects(payload.allowedEffects) ??
    inferAgentEffectsForStage(stageName);
  const report = await pipeline.run({
    runId,
    stage: stageName,
    capability: stageName,
    harness: driver.id,
    provider: meta.id,
    allowedEffects,
    routing: {
      workType: inferWorkTypeForStage(stageName),
      capabilityTier: parseCapabilityTier(payload.capabilityTier),
      ...(effort !== undefined ? { effort } : {}),
      enforcement: "catalog-enforced",
    },
    invocation: {
      promptPath,
      ...(jsonSchemaPath !== undefined ? { jsonSchemaPath } : {}),
      workingDir,
      stage: stageName,
      model,
      ...(effort !== undefined ? { effort } : {}),
      maxTurns:
        Number.isFinite(maxTurns) && maxTurns >= 1
          ? maxTurns
          : DEFAULT_MAX_TURNS,
      ...(tools.length > 0 ? { tools } : {}),
      allowedTools,
      ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
      ...(pluginDirs.length > 0 ? { pluginDirs } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(blockOutsideReads ? { blockOutsideReads: true } : {}),
      ...(trustedInputsOnly ? { trustedInputsOnly } : {}),
      sandbox: {
        workspaceDir: workingDir,
        allowNetworkHosts,
        readOnlyPaths: [],
        mode: sandboxMode,
      },
      traceparent,
      credential: effectiveCredential,
    },
    outputDir,
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(typeof payload.exportPatchOnSuccess === "boolean"
      ? { exportPatchOnSuccess: payload.exportPatchOnSuccess }
      : {}),
    ...(customTransport !== undefined ? { transport: customTransport } : {}),
  });

  const isSuccess = report.runResult.status === "pass";
  const modelsUsed =
    report.outcome.modelsUsed && report.outcome.modelsUsed.length > 0
      ? report.outcome.modelsUsed.join(",")
      : model;
  const executionFile =
    report.outcome.executionFilePath ??
    report.outcome.runResultPath ??
    report.outcome.transcriptPath;
  const executionFileClean =
    report.outcome.executionFileClean ??
    (report.runResult.stopReason !== "schema-invalid" &&
      report.runResult.stopReason !== "policy-blocked");
  const handoffReason =
    report.outcome.handoffReason ?? report.runResult.handoffReason ?? "";
  const handoff = Boolean(payload.fallbackReady) && handoffReason !== "";
  for (const line of legLog.zeroTurnErrorLines({
    isSuccess,
    handoff,
    turnsUsed: report.outcome.turnsUsed,
    harnessProblems: report.outcome.harnessProblems ?? [],
  })) {
    process.stderr.write(line);
  }
  const { failureClass } = report.runResult;
  process.stderr.write(
    legLog.refusedThenStoppedWarning(failureClass, handoffReason, handoff),
  );

  return formatAdapterResult({
    resultJson: {
      ok: isSuccess,
      providerId: meta.id,
      harness: driver.id,
      status: report.runResult.status,
      ...(report.runResult.failureClass
        ? { code: report.runResult.failureClass }
        : {}),
      stopReason: report.runResult.stopReason,
      turnsUsed: report.outcome.turnsUsed,
      usage: report.outcome.usage,
      transcriptPath: report.outcome.transcriptPath,
      canonicalTranscriptPath: report.outcome.canonicalTranscriptPath ?? "",
      runResultPath: report.outcome.runResultPath ?? "",
      executionFilePath: executionFile,
      otelFile: report.outcome.otelFile ?? "",
      logFile: report.outcome.logFile ?? "",
      structuredOutputPath: report.outcome.structuredOutputPath ?? "",
      harnessProblems: report.outcome.harnessProblems ?? [],
    },
    outcome: isSuccess ? "success" : "failure",
    ...(report.runResult.failureClass
      ? { failureClass: report.runResult.failureClass }
      : {}),
    handoff,
    handoffReason,
    resetsAt: report.outcome.resetsAt ?? "",
    turnsUsed: report.outcome.turnsUsed,
    modelsUsed,
    credential: credResult.secretName,
    executionFile,
    executionFileClean,
    transcriptFile: report.outcome.transcriptPath ?? "",
    otelFile: report.outcome.otelFile ?? "",
    logFile: report.outcome.logFile ?? "",
    structuredOutputFile: report.outcome.structuredOutputPath ?? "",
    runResultFile: report.outcome.runResultPath ?? "",
  });
}

export const ADAPTER_SYNC_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["resolve-adapter", handleResolveAdapter]];

export const ADAPTER_ASYNC_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => Promise<CommandResult>,
][] = [["invoke-agent-adapter", handleInvokeAgentAdapter]];
