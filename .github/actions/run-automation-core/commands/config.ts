import process from "node:process";

import { planStageExecution } from "#automation-core/capabilities/pull-request-review";
import {
  activeKillSwitch,
  normalizeStageKey,
  PRE_SANDBOX_ALLOWED_STAGES,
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
import { renderReviewPolicyDifferences } from "./review-policy.ts";
import {
  DEFAULT_STAGE_ROUTING,
  loadWorkspaceConfig,
  readOptionalPayload,
  requireStagedFile,
  resolvePromptOrSchemaFile,
} from "./shared.ts";
import { NO_SETUP, resolveTrustedSetup } from "./trusted-setup.ts";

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
  const killSwitch = activeKillSwitch(providerMeta.id, resolveEffectiveSwitches(process.env));
  const enabled =
    isStageConfigured(canonicalStage, stageExec, stagePolicy?.enabled, nestedClassifier) &&
    killSwitch === undefined;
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

  const setup =
    enabled && PRE_SANDBOX_ALLOWED_STAGES.has(canonicalStage)
      ? resolveTrustedSetup(ctx.workspaceDir, config.setup)
      : { ...NO_SETUP, installPlaywright: enabled && config.setup.installPlaywright };

  const stageName = canonicalStage || "resolve-config";
  const settings = `model=${model}, effort=${runtime.effort}, maxTurns=${String(runtime.maxTurns)}`;
  const outcome = enabled
    ? {
        summaryMarkdown: "",
        logText: `${stageName} - PASS: resolved automation configuration from ${source} (${settings})`,
      }
    : {
        summaryMarkdown: renderStageStepSummary({
          stageId: stageName,
          status: "skip",
          summary:
            killSwitch === undefined
              ? `Not started: ${source} turns this stage off. Fix: turn it on there when it may run again.`
              : `Not started: ${killSwitch} is on. Fix: turn it off when the provider may run again.`,
          detailsBody: settings,
        }),
      };

  return {
    outputs: buildResolvedConfigOutputs({
      config,
      canonicalStage,
      enabled,
      killSwitch,
      providerMeta,
      harness,
      model,
      nestedClassifier,
      setup,
      ...runtime,
    }),
    ...outcome,
    alwaysSummarize: killSwitch !== undefined,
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
      "result-json": JSON.stringify({ promptFile: resolvedPrompt, jsonSchemaFile: resolvedSchema }),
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
  const plan = planStageExecution({ executionMode, stageOrder, enabledStages });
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

function handleReportReviewPolicy(ctx: CommandExecutionContext): CommandResult {
  const { config } = loadWorkspaceConfig(ctx);
  return {
    outputs: { "review-policy": JSON.stringify(config.reviewPolicy) },
    summaryMarkdown: renderReviewPolicyDifferences(config.reviewPolicy, config.policy.path),
  };
}

export const CONFIG_COMMANDS: readonly [string, (ctx: CommandExecutionContext) => CommandResult][] =
  [
    ["resolve-config", handleResolveConfig],
    ["resolve-prompt", handleResolvePrompt],
    ["plan-stage-dag", handlePlanStageDag],
    ["report-review-policy", handleReportReviewPolicy],
  ];
