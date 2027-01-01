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
  refusalResetsAt,
  resolveAdapterHandoff,
  resolveStageAdapterConfig,
} from "#automation-core/agent-execution";
import { normalizeStageKey } from "#automation-core/config";
import {
  formatHarnessProblemText,
  sanitizeTelemetryHarnessProblems,
} from "#automation-core/telemetry";
import {
  type AgentInvocation,
  type HarnessId,
  inferAgentEffectsForStage,
  inferWorkTypeForStage,
  type SandboxPolicy,
} from "#automation-core/types";

import { prepareOutputDir, resolveCliDir } from "./adapter-paths.ts";
import {
  type AdapterResultFields,
  formatAdapterResult,
  parseAllowedEffects,
  parseEffortLevel,
  parseExtraEnv,
  parseModelLevel,
  parsePositiveInteger,
  parseStrictBoolean,
  readInvokePayload,
  resolveJudgeProvenance,
  toStringArray,
} from "./adapter-payload.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { publishableHarnessProblems } from "./harness-problems.ts";
import { maxSubagentsFor } from "./harness-settings.ts";
import { nonEmptyString, readTrimmedString } from "./payload.ts";
import {
  buildResolvedAdapterResult,
  enforcesAdHocReadBoundary,
  loadCredentialWithProviderFallback,
  parseAllowedHarnesses,
  resolveToolConstraints,
} from "./provider-fallback.ts";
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
    execute: (request) => {
      if (request.command === "bwrap" && request.args !== undefined) {
        const sepIdx = request.args.indexOf("--");
        if (sepIdx !== -1 && sepIdx + 1 < request.args.length) {
          const args = [...request.args];
          args[sepIdx + 1] = overrideBin;
          return base.execute({ ...request, args: Object.freeze(args) });
        }
      }
      return base.execute({ ...request, command: overrideBin });
    },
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
  return buildResolvedAdapterResult({
    meta,
    harness,
    stageKey,
    rawAllowedHarnesses: payload.allowedHarnesses,
    fallbackHarnesses: config.execution.harnesses,
    env: process.env,
  });
}

type InvokePayload = Readonly<Record<string, unknown>>;

const nonEmptyList = (items: readonly string[]): readonly string[] | undefined =>
  items.length > 0 ? items : undefined;
const readStageName = (ctx: CommandExecutionContext, payload: InvokePayload): string =>
  normalizeStageKey(nonEmptyString(payload.stage) ?? (ctx.stage || "execution"));
const readMaxTurns = (raw: unknown): number => {
  const maxTurns = Number(raw ?? DEFAULT_MAX_TURNS);
  return Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : DEFAULT_MAX_TURNS;
};
const readTimeoutMs = (raw: unknown): number | undefined =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
const isTrueFlag = (value: unknown): boolean => typeof value === "boolean" && value;
const isFalseFlag = (value: unknown): boolean => typeof value === "boolean" && !value;

function readCheckToolsDir(): readonly string[] {
  const dir = readTrimmedString(process.env.AUTOMATION_CHECK_TOOLS_DIR);
  return path.isAbsolute(dir) ? [dir] : [];
}

function readLock(
  payload: InvokePayload,
  harness: string,
): Pick<RunAgentPipelineInput, "lockFileCommands" | "isolationLockDirs"> {
  const ownDirs = harness === "gemini" ? readCheckToolsDir() : [];
  return {
    lockFileCommands:
      parseStrictBoolean(payload.lockFileCommands, "lockFileCommands") ??
      (ownDirs.length > 0 ? true : undefined),
    isolationLockDirs: nonEmptyList([...toStringArray(payload.isolationLockDirs), ...ownDirs]),
  };
}

function readSandboxPolicy(
  payload: InvokePayload,
  workingDir: string,
  harness: string,
): SandboxPolicy {
  const isExternal = payload.sandboxMode === "external" || isFalseFlag(payload.sandbox);
  const readOnlyPaths = [
    ...new Set([
      ...toStringArray(payload.readOnlyPaths),
      ...(harness === "claude-code" ? readCheckToolsDir() : []),
    ]),
  ];
  return { workspaceDir: workingDir, readOnlyPaths, mode: isExternal ? "external" : "bwrap" };
}

function readInvocation(
  ctx: CommandExecutionContext,
  payload: InvokePayload,
  resolved: Pick<AgentInvocation, "credential" | "model" | "workingDir"> & {
    readonly stage: string;
    readonly harness: HarnessId;
  },
): AgentInvocation {
  return {
    ...resolved,
    promptPath: String(payload.promptPath ?? ""),
    jsonSchemaPath: nonEmptyString(payload.jsonSchemaPath),
    effort: parseEffortLevel(payload.effort),
    maxTurns: readMaxTurns(payload.maxTurns),
    maxSubagents: maxSubagentsFor(resolved.harness, payload.harnessSettings),
    ...resolveToolConstraints(payload),
    pluginDirs: nonEmptyList(pluginDirsForRun(ctx, payload, resolved.workingDir)),
    permissionMode: nonEmptyString(payload.permissionMode),
    blockOutsideReads:
      (parseStrictBoolean(payload.blockOutsideReads, "blockOutsideReads") ?? false) ||
      enforcesAdHocReadBoundary(resolved.harness, resolved.stage),
    extraEnv: parseExtraEnv(payload.extraEnv),
    strictIsolation:
      (parseStrictBoolean(payload.strictIsolation, "strictIsolation") ?? false) ||
      (parseStrictBoolean(payload.verifyIsolation, "verifyIsolation") ?? false),
    sandbox: readSandboxPolicy(payload, resolved.workingDir, resolved.harness),
    standardsDir: nonEmptyString(payload.standardsDir),
    traceparent: nonEmptyString(payload.traceparent) ?? `00-${"0".repeat(32)}-${"1".repeat(16)}-01`,
  };
}

function readPipelineInput(
  ctx: CommandExecutionContext,
  payload: InvokePayload,
  selected: {
    readonly harness: HarnessId;
    readonly provider: string;
    readonly stage: string;
    readonly invocation: AgentInvocation;
  },
): RunAgentPipelineInput {
  const { stage, invocation } = selected;
  const runId = readTrimmedString(payload.runId) || `run-${Date.now()}-${process.pid}`;
  const allowedEffects =
    parseAllowedEffects(payload.allowedEffects) ?? inferAgentEffectsForStage(stage);
  const isReadOnlyStage =
    allowedEffects.length > 0 && allowedEffects.every((effect) => effect === "read-only");
  const isSingleShotNoTools = invocation.tools !== undefined && invocation.tools.length === 0;
  return {
    ...selected,
    runId,
    capability: stage,
    allowedEffects,
    enableProblemReportingMcp:
      selected.harness === "claude-code" && isReadOnlyStage && !isSingleShotNoTools,
    routing: {
      workType: inferWorkTypeForStage(stage),
      capabilityTier: parseModelLevel(payload.modelLevel ?? payload.capabilityTier),
      effort: invocation.effort,
      enforcement: "catalog-enforced",
    },
    outputDir: prepareOutputDir(payload, runId),
    judgeProvenance: resolveJudgeProvenance({
      stage,
      harness: selected.harness,
      model: invocation.model,
      promptPath: invocation.promptPath,
      jsonSchemaPath: invocation.jsonSchemaPath,
      explicitCatalogSha: payload.catalogSha,
      explicitRubricHash: payload.rubricHash,
    }),
    standingInstructionsPath: nonEmptyString(payload.standingInstructionsPath),
    timeoutMs: readTimeoutMs(payload.timeoutMs),
    maxOutputBytes: parsePositiveInteger(payload.maxOutputBytes, "maxOutputBytes"),
    liveLog: isTrueFlag(payload.liveLog),
    writeLogFile: isTrueFlag(payload.writeLogFile),
    writeTranscriptJson: isTrueFlag(payload.writeTranscriptJson),
    verifyIsolation: parseStrictBoolean(payload.verifyIsolation, "verifyIsolation") ?? false,
    ...readLock(payload, selected.harness),
    managedSettingsPath: nonEmptyString(payload.managedSettingsPath),
    cliDir: resolveCliDir(payload),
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
    executionFile:
      outcome.executionFilePath ??
      outcome.transcriptJsonPath ??
      outcome.runResultPath ??
      outcome.transcriptPath,
    executionFileClean:
      outcome.executionFileClean ??
      !["schema-invalid", "policy-blocked"].includes(runResult.stopReason),
  };
}

function writeRunWarnings(
  { outcome, runResult }: PipelineExecutionReport,
  harnessProblems: readonly string[],
  handoff: boolean,
  handoffReason: string,
): void {
  const errorLines = legLog.zeroTurnErrorLines({
    isSuccess: runResult.status === "pass",
    handoff,
    turnsUsed: outcome.turnsUsed,
    harnessProblems,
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
    transcriptJsonPath: outcome.transcriptJsonPath ?? "",
    canonicalTranscriptPath: outcome.canonicalTranscriptPath ?? "",
    runResultPath: outcome.runResultPath ?? "",
    executionFilePath,
    otelFile: outcome.otelFile ?? "",
    logFile: outcome.logFile ?? "",
    structuredOutputPath: outcome.structuredOutputPath ?? "",
  };
}

async function handleInvokeAgentAdapter(ctx: CommandExecutionContext): Promise<CommandResult> {
  const payload = readInvokePayload(ctx);
  const requestedProvider = getProviderMetadata(String(payload.providerId ?? "claude"));
  const requestedDriver = getHarnessDriver(
    readTrimmedString(payload.harness) || requestedProvider.id,
  );
  const workingDir = String(payload.workingDir ?? ctx.workspaceDir);
  assertTrustedRunBinary(ctx, payload, workingDir);

  const { config } = loadWorkspaceConfig(ctx);
  const allowedHarnesses = parseAllowedHarnesses(
    payload.allowedHarnesses ?? process.env.AUTOMATION_ALLOWED_HARNESSES,
    config.execution.harnesses,
  );
  const resolvedAuth = await loadCredentialWithProviderFallback({
    provider: requestedProvider,
    driver: requestedDriver,
    allowedHarnesses,
    payload,
    model: readTrimmedString(payload.model),
    env: process.env,
  });
  if (!resolvedAuth.ok) {
    return resolvedAuth.failureResult;
  }
  const { provider, driver, credential, secretName, model } = resolvedAuth;

  const stage = readStageName(ctx, payload);
  const invocation = readInvocation(ctx, payload, {
    workingDir,
    stage,
    harness: driver.id,
    model,
    credential,
  });
  const report = await createExecutionPipeline().run(
    readPipelineInput(ctx, payload, {
      harness: driver.id,
      provider: provider.id,
      stage,
      invocation,
    }),
  );

  const { outcome, runResult } = report;
  const { handoff, handoffReason } = resolveAdapterHandoff({
    authMode: credential.authMode,
    credentialKind: readTrimmedString(payload.credentialKind),
    fallbackReady: Boolean(payload.fallbackReady),
    failureClass: runResult.failureClass,
    rawHandoffReason: outcome.handoffReason ?? runResult.handoffReason ?? "",
    apiErrorStatus: report.apiErrorStatus,
    limitRejected: report.limitRejected,
  });
  const harnessProblems = publishableHarnessProblems(stage, runResult.harnessProblems ?? []);
  writeRunWarnings(report, harnessProblems.map(formatHarnessProblemText), handoff, handoffReason);

  const executionFile = executionFileFields(report);
  const telemetryProblems = sanitizeTelemetryHarnessProblems(harnessProblems);
  return formatAdapterResult({
    ...executionFile,
    resultJson: {
      ...adapterResultJson(
        report,
        { providerId: provider.id, harness: driver.id },
        executionFile.executionFile,
      ),
      harnessProblems,
    },
    outcome: runResult.status === "pass" ? "success" : "failure",
    failureClass: runResult.failureClass,
    handoff,
    handoffReason,
    resetsAt:
      refusalResetsAt({
        failureClass: runResult.failureClass,
        limitRejected: report.limitRejected,
        resetsAt: outcome.resetsAt,
      }) ?? "",
    turnsUsed: outcome.turnsUsed,
    modelsUsed: nonEmptyList(outcome.modelsUsed ?? [])?.join(",") ?? model,
    credential: secretName,
    transcriptFile: outcome.transcriptPath,
    transcriptJsonFile: outcome.transcriptJsonPath,
    otelFile: outcome.otelFile,
    logFile: outcome.logFile,
    structuredOutputFile: outcome.structuredOutputPath,
    runResultFile: outcome.runResultPath,
    harnessProblems: harnessProblems.length,
    harnessProblemsJson: telemetryProblems ? JSON.stringify(telemetryProblems) : "",
  });
}

type SyncHandler = (ctx: CommandExecutionContext) => CommandResult;
type AsyncHandler = (ctx: CommandExecutionContext) => Promise<CommandResult>;
export const ADAPTER_SYNC_COMMANDS: readonly [string, SyncHandler][] = [
  ["resolve-adapter", handleResolveAdapter],
];
export const ADAPTER_ASYNC_COMMANDS: readonly [string, AsyncHandler][] = [
  ["invoke-agent-adapter", handleInvokeAgentAdapter],
];
