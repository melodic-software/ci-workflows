import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { planStageExecution } from "#automation-core/capabilities/pull-request-review";
import {
  activeBreaker,
  normalizeStageKey,
  parsePreSandboxCommand,
  resolveEffectiveSwitches,
  resolveSemanticClassifierConfig,
  SECTIONED_PROMPT_STAGES,
  stagedPromptPath,
} from "#automation-core/config";
import { renderStageStepSummary } from "#automation-core/presentation";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  buildResolvedConfigOutputs,
  isStageConfigured,
  resolveStageModel,
  resolveStageProviderAndHarness,
  resolveStageRuntimeSettings,
} from "./config-resolution.ts";
import {
  DEFAULT_STAGE_ROUTING,
  loadWorkspaceConfig,
  readOptionalPayload,
  requireStagedFile,
  resolvePromptOrSchemaFile,
} from "./shared.ts";

function resolveRegularRepoFile(realWorkspace: string, scriptRelPath: string): string | null {
  let current = realWorkspace;
  const segments = scriptRelPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment || segment === "." || segment === "..") return null;
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return null;
    const isLast = i === segments.length - 1;
    if (isLast ? !stat.isFile() : !stat.isDirectory()) return null;
  }
  const realTarget = fs.realpathSync(current);
  const rel = path.relative(realWorkspace, realTarget);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return realTarget;
}

function computePreSandboxScriptSha256(workspaceDir: string, command: string | undefined): string {
  if (!command) return "";
  const parsed = parsePreSandboxCommand(command);
  if (parsed === null || !fs.existsSync(workspaceDir)) return "";
  const realTarget = resolveRegularRepoFile(fs.realpathSync(workspaceDir), parsed.scriptRelPath);
  if (realTarget === null) return "";
  return crypto.createHash("sha256").update(fs.readFileSync(realTarget)).digest("hex");
}

function handleResolveConfig(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config, source } = loadWorkspaceConfig(ctx);
  const canonicalStage = ctx.stage ? normalizeStageKey(ctx.stage) : "";
  const stagePolicy = canonicalStage ? config.stages[canonicalStage] : undefined;
  const stageExec = canonicalStage ? config.execution.stages[canonicalStage] : undefined;
  const nestedClassifier =
    canonicalStage === "merge-risk-classifier"
      ? resolveSemanticClassifierConfig(config)
      : undefined;
  const defaults =
    canonicalStage && Object.hasOwn(DEFAULT_STAGE_ROUTING, canonicalStage)
      ? DEFAULT_STAGE_ROUTING[canonicalStage]
      : undefined;

  const { providerMeta, harness, overridden } = resolveStageProviderAndHarness({
    config,
    stageExec,
    canonicalStage,
    payload,
  });
  const breaker = activeBreaker(providerMeta.id, resolveEffectiveSwitches(process.env));
  const enabled =
    isStageConfigured(canonicalStage, stageExec, stagePolicy?.enabled, nestedClassifier) &&
    breaker === undefined;
  const model = resolveStageModel({
    enabled,
    harness,
    overridden,
    stageExec,
    defaultLevel: defaults?.profile?.capabilityTier ?? "balanced",
    payload,
  });
  const runtime = resolveStageRuntimeSettings({
    config,
    canonicalStage,
    stagePolicy,
    stageExec,
    nestedClassifier,
    defaults,
    payload,
  });

  const preSandboxScriptSha256 = computePreSandboxScriptSha256(
    ctx.workspaceDir,
    config.setup.preSandboxCommand,
  );

  return {
    outputs: buildResolvedConfigOutputs({
      config,
      canonicalStage,
      enabled,
      breaker,
      providerMeta,
      harness,
      model,
      nestedClassifier,
      preSandboxScriptSha256,
      ...runtime,
    }),
    summaryMarkdown: renderStageStepSummary({
      stageId: canonicalStage || "resolve-config",
      status: enabled ? "pass" : "skip",
      summary:
        breaker === undefined
          ? `Resolved automation configuration from ${source}`
          : `Not started: ${breaker} is on`,
      detailsBody: `model=${model}, effort=${runtime.effort}, maxTurns=${String(runtime.maxTurns)}`,
    }),
    alwaysSummarize: breaker !== undefined,
  };
}

function resolveStagePrompt(ctx: CommandExecutionContext): string {
  const stage = SECTIONED_PROMPT_STAGES.find((name) => name === ctx.stage);
  return stage !== undefined && ctx.promptFile === stagedPromptPath(stage)
    ? requireStagedFile(ctx.workspaceDir, ctx.promptFile)
    : resolvePromptOrSchemaFile(ctx, ctx.promptFile);
}

function handleResolvePrompt(ctx: CommandExecutionContext): CommandResult {
  const { promptFile, jsonSchemaFile } = ctx;
  if (!promptFile) {
    throw new Error("resolve-prompt requires prompt-file");
  }
  const resolvedPrompt = resolveStagePrompt(ctx);
  const resolvedSchema = jsonSchemaFile ? resolvePromptOrSchemaFile(ctx, jsonSchemaFile) : "";
  return {
    outputs: {
      "resolved-prompt-file": resolvedPrompt,
      "resolved-schema-file": resolvedSchema,
      "result-json": JSON.stringify({
        promptFile: resolvedPrompt,
        jsonSchemaFile: resolvedSchema,
      }),
    },
    summaryMarkdown: "",
  };
}

function handlePlanStageDag(ctx: CommandExecutionContext): CommandResult {
  const { payloadFile, payload: inlinePayload } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const { config } = loadWorkspaceConfig(ctx);
  const enabledStages = Array.isArray(payload.enabledStages)
    ? payload.enabledStages.filter((s): s is string => typeof s === "string" && s !== "")
    : Object.entries(config.stages)
        .filter(([, entry]) => entry.enabled)
        .map(([name]) => name);
  const executionMode =
    payload.executionMode === "sync" || payload.executionMode === "parallel"
      ? payload.executionMode
      : config.pipeline.executionMode;
  const stageOrder = Array.isArray(payload.stageOrder)
    ? payload.stageOrder.filter((s): s is string => typeof s === "string")
    : config.pipeline.stageOrder;
  const plan = planStageExecution({
    executionMode,
    stageOrder,
    enabledStages,
  });
  return {
    outputs: {
      "result-json": JSON.stringify(plan),
      "pipeline-execution-mode": plan.executionMode,
      "pipeline-stage-order": JSON.stringify(plan.orderedStages),
      "pipeline-waves": JSON.stringify(plan.waves),
    },
    summaryMarkdown: "",
  };
}

export const CONFIG_COMMANDS: readonly [string, (ctx: CommandExecutionContext) => CommandResult][] =
  [
    ["resolve-config", handleResolveConfig],
    ["resolve-prompt", handleResolvePrompt],
    ["plan-stage-dag", handlePlanStageDag],
  ];
