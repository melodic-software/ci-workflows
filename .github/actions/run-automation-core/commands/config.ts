import process from "node:process";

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
    summaryMarkdown: renderStageStepSummary({
      stageId: canonicalStage || "resolve-config",
      status: enabled ? "pass" : "skip",
      summary:
        killSwitch === undefined
          ? `Resolved automation configuration from ${source}`
          : `Not started: ${killSwitch} is on`,
      detailsBody: `model=${model}, effort=${runtime.effort}, maxTurns=${String(runtime.maxTurns)}`,
    }),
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

export const CONFIG_COMMANDS: readonly [string, (ctx: CommandExecutionContext) => CommandResult][] =
  [
    ["resolve-config", handleResolveConfig],
    ["resolve-prompt", handleResolvePrompt],
  ];
