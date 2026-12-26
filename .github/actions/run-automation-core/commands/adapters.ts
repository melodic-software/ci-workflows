import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  createExecutionPipeline,
  createProcessTransport,
  DEFAULT_MAX_TURNS,
  type ExecutionTransport,
  getHarnessDriver,
  getProviderMetadata,
  type PipelineExecutionReport,
  type RunAgentPipelineInput,
  resolveStageAdapterConfig,
} from "#automation-core/agent-execution";
import { normalizeStageKey } from "#automation-core/config";
import {
  type AgentInvocation,
  inferAgentEffectsForStage,
  inferWorkTypeForStage,
  type SandboxPolicy,
  SecurityGuardError,
} from "#automation-core/types";

import { loadAdapterCredential } from "./adapter-credential.ts";
import {
  type AdapterResultFields,
  formatAdapterResult,
  parseAllowedEffects,
  parseCapabilityTier,
  parseEffortLevel,
  readInvokePayload,
  resolveJudgeProvenance,
  toStringArray,
} from "./adapter-payload.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { nonEmptyString, readTrimmedString } from "./payload.ts";
import { loadWorkspaceConfig, readOptionalPayload } from "./shared.ts";
import { assertTrustedRunBinary, pluginDirsForRun } from "./trusted-inputs.ts";
import * as legLog from "./zero-turn-log.ts";

function resolveTransportOverride(
  ctx: CommandExecutionContext,
  binary: unknown,
): ExecutionTransport | undefined {
  const overrideBin = readTrimmedString(binary);
  if (overrideBin === "") {
    return undefined;
  }
  const base = createProcessTransport(ctx.runProcess);
  return {
    execute: (request) => base.execute({ ...request, command: overrideBin }),
  };
}

function handleResolveAdapter(ctx: CommandExecutionContext): CommandResult {
  const { stage } = ctx;
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const rawStageKey =
    typeof payload.stage === "string" && payload.stage !== "" ? payload.stage : stage;
  const stageKey = rawStageKey ? normalizeStageKey(rawStageKey) : "";
  const rawProvider =
    readTrimmedString(payload.provider) || readTrimmedString(process.env.AUTOMATION_PROVIDER);

  const stageResolved = rawProvider
    ? undefined
    : resolveStageAdapterConfig({ config, stage: stageKey });
  const providerInput = rawProvider || stageResolved?.provider || config.execution.defaultHarness;
  const meta = getProviderMetadata(providerInput);
  const harness = rawProvider
    ? meta.defaultHarness
    : (stageResolved?.harness ?? meta.defaultHarness);
  if (!config.execution.harnesses.includes(harness)) {
    throw new SecurityGuardError(
      "HARNESS_NOT_PERMITTED",
      `harness "${harness}" is not enabled in execution.harnesses for stage "${stageKey}"`,
    );
  }

  const resolved = {
    providerId: meta.id,
    harness,
    credentialEnvVar: meta.defaultEnvVar,
  };

  return {
    outputs: {
      "result-json": JSON.stringify(resolved),
      provider: String(resolved.providerId),
      harness: String(resolved.harness),
      "provider-credential-env": String(resolved.credentialEnvVar),
    },
    summaryMarkdown: "",
  };
}

type InvokePayload = Readonly<Record<string, unknown>>;

function nonEmptyList(items: readonly string[]): readonly string[] | undefined {
  return items.length > 0 ? items : undefined;
}

function readStageName(ctx: CommandExecutionContext, payload: InvokePayload): string {
  return normalizeStageKey(nonEmptyString(payload.stage) ?? (ctx.stage || "execution"));
}

function readMaxTurns(raw: unknown): number {
  const maxTurns = Number(raw ?? DEFAULT_MAX_TURNS);
  return Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : DEFAULT_MAX_TURNS;
}

function readTimeoutMs(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function readSandboxPolicy(payload: InvokePayload, workingDir: string): SandboxPolicy {
  const isExternal = payload.sandboxMode === "external" || payload.sandbox === false;
  const checkToolsDir = readTrimmedString(process.env.AUTOMATION_CHECK_TOOLS_DIR);
  const readOnlyPaths = [
    ...new Set([
      ...toStringArray(payload.readOnlyPaths),
      ...(checkToolsDir !== "" && path.isAbsolute(checkToolsDir) ? [checkToolsDir] : []),
    ]),
  ];
  return {
    workspaceDir: workingDir,
    allowNetworkHosts: toStringArray(payload.allowNetworkHosts),
    readOnlyPaths,
    mode: isExternal ? "external" : "bwrap",
  };
}

function readInvocation(
  ctx: CommandExecutionContext,
  payload: InvokePayload,
  resolved: Pick<AgentInvocation, "credential" | "model" | "workingDir"> & {
    readonly stage: string;
  },
): AgentInvocation {
  return {
    ...resolved,
    promptPath: String(payload.promptPath ?? ""),
    jsonSchemaPath: nonEmptyString(payload.jsonSchemaPath),
    effort: parseEffortLevel(payload.effort),
    maxTurns: readMaxTurns(payload.maxTurns),
    tools: nonEmptyList(toStringArray(payload.tools)),
    allowedTools: toStringArray(payload.allowedTools),
    disallowedTools: nonEmptyList(toStringArray(payload.disallowedTools)),
    pluginDirs: nonEmptyList(pluginDirsForRun(ctx, payload, resolved.workingDir)),
    permissionMode: nonEmptyString(payload.permissionMode),
    blockOutsideReads: payload.blockOutsideReads === true,
    sandbox: readSandboxPolicy(payload, resolved.workingDir),
    traceparent: nonEmptyString(payload.traceparent) ?? `00-${"0".repeat(32)}-${"1".repeat(16)}-01`,
  };
}

function prepareOutputDir(payload: InvokePayload, runId: string): string {
  const baseTmp = readTrimmedString(process.env.RUNNER_TEMP) || os.tmpdir();
  const outputDir =
    readTrimmedString(payload.outputDir) ||
    path.join(baseTmp, `automation-adapter-${runId}-${process.pid}`);
  mkdirSync(outputDir, { recursive: true });
  return outputDir;
}

function readPipelineInput(
  ctx: CommandExecutionContext,
  payload: InvokePayload,
  selected: {
    readonly harness: string;
    readonly provider: string;
    readonly stage: string;
    readonly invocation: AgentInvocation;
  },
): RunAgentPipelineInput {
  const { stage, invocation } = selected;
  const runId = readTrimmedString(payload.runId) || `run-${Date.now()}-${process.pid}`;
  return {
    ...selected,
    runId,
    capability: stage,
    allowedEffects: parseAllowedEffects(payload.allowedEffects) ?? inferAgentEffectsForStage(stage),
    routing: {
      workType: inferWorkTypeForStage(stage),
      capabilityTier: parseCapabilityTier(payload.capabilityTier),
      effort: invocation.effort,
      enforcement: "catalog-enforced",
    },
    outputDir: prepareOutputDir(payload, runId),
    judgeProvenance: resolveJudgeProvenance({
      stage,
      model: invocation.model,
      promptPath: invocation.promptPath,
      jsonSchemaPath: invocation.jsonSchemaPath,
      explicitCatalogSha: payload.catalogSha,
      explicitRubricHash: payload.rubricHash,
    }),
    timeoutMs: readTimeoutMs(payload.timeoutMs),
    exportPatchOnSuccess:
      typeof payload.exportPatchOnSuccess === "boolean" ? payload.exportPatchOnSuccess : undefined,
    processExecutor: ctx.runProcess,
    transport: resolveTransportOverride(ctx, payload.binary),
  };
}

function executionFileFields({
  outcome,
  runResult,
}: PipelineExecutionReport): Pick<AdapterResultFields, "executionFile" | "executionFileClean"> {
  return {
    executionFile: outcome.executionFilePath ?? outcome.runResultPath ?? outcome.transcriptPath,
    executionFileClean:
      outcome.executionFileClean ??
      !["schema-invalid", "policy-blocked"].includes(runResult.stopReason),
  };
}

function writeRunWarnings(
  { outcome, runResult }: PipelineExecutionReport,
  handoff: boolean,
  handoffReason: string,
): void {
  const errorLines = legLog.zeroTurnErrorLines({
    isSuccess: runResult.status === "pass",
    handoff,
    turnsUsed: outcome.turnsUsed,
    harnessProblems: outcome.harnessProblems ?? [],
  });
  for (const line of errorLines) {
    process.stderr.write(line);
  }
  process.stderr.write(
    legLog.refusedThenStoppedWarning(runResult.failureClass, handoffReason, handoff),
  );
}

function adapterResultJson(
  { outcome, runResult }: PipelineExecutionReport,
  ids: { readonly providerId: string; readonly harness: string },
  executionFilePath: string | undefined,
): Readonly<Record<string, unknown>> {
  return {
    ok: runResult.status === "pass",
    ...ids,
    status: runResult.status,
    code: runResult.failureClass || undefined,
    stopReason: runResult.stopReason,
    turnsUsed: outcome.turnsUsed,
    usage: outcome.usage,
    transcriptPath: outcome.transcriptPath,
    canonicalTranscriptPath: outcome.canonicalTranscriptPath ?? "",
    runResultPath: outcome.runResultPath ?? "",
    executionFilePath,
    otelFile: outcome.otelFile ?? "",
    logFile: outcome.logFile ?? "",
    structuredOutputPath: outcome.structuredOutputPath ?? "",
    harnessProblems: outcome.harnessProblems ?? [],
  };
}

async function handleInvokeAgentAdapter(ctx: CommandExecutionContext): Promise<CommandResult> {
  const payload = readInvokePayload(ctx);
  const provider = getProviderMetadata(String(payload.providerId ?? "claude"));
  const driver = getHarnessDriver(readTrimmedString(payload.harness) || provider.id);
  const workingDir = String(payload.workingDir ?? ctx.workspaceDir);
  assertTrustedRunBinary(ctx, payload, workingDir);

  const model = readTrimmedString(payload.model);
  const loaded = await loadAdapterCredential({
    providerId: provider.id,
    credentialKind: payload.credentialKind,
    explicitEnvVar: payload.credentialEnvVar,
    explicitSecretName: payload.secretName,
    model,
    env: process.env,
  });
  if (!loaded.ok) {
    return loaded.failureResult;
  }

  const stage = readStageName(ctx, payload);
  const { credential } = loaded;
  const report = await createExecutionPipeline().run(
    readPipelineInput(ctx, payload, {
      harness: driver.id,
      provider: provider.id,
      stage,
      invocation: readInvocation(ctx, payload, { workingDir, stage, model, credential }),
    }),
  );

  const { outcome, runResult } = report;
  const handoffReason = outcome.handoffReason ?? runResult.handoffReason ?? "";
  const handoff = Boolean(payload.fallbackReady) && handoffReason !== "";
  writeRunWarnings(report, handoff, handoffReason);

  const executionFile = executionFileFields(report);
  return formatAdapterResult({
    ...executionFile,
    resultJson: adapterResultJson(
      report,
      { providerId: provider.id, harness: driver.id },
      executionFile.executionFile,
    ),
    outcome: runResult.status === "pass" ? "success" : "failure",
    failureClass: runResult.failureClass,
    handoff,
    handoffReason,
    resetsAt: outcome.resetsAt ?? "",
    turnsUsed: outcome.turnsUsed,
    modelsUsed: nonEmptyList(outcome.modelsUsed ?? [])?.join(",") ?? model,
    credential: loaded.secretName,
    transcriptFile: outcome.transcriptPath,
    otelFile: outcome.otelFile,
    logFile: outcome.logFile,
    structuredOutputFile: outcome.structuredOutputPath,
    runResultFile: outcome.runResultPath,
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
