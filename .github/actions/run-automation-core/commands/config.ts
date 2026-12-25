import process from "node:process";

import { getProviderMetadata } from "#automation-core/agent-execution";
import { planStageExecution } from "#automation-core/capabilities/pull-request-review";
import {
  activeBreaker,
  DEFAULT_STAGE_INCREMENTAL_CONFIG,
  normalizeStageKey,
  resolveEffectiveSwitches,
  resolveSemanticClassifierConfig,
  resolveTierForAdapter,
  SECTIONED_PROMPT_STAGES,
  stagedPromptPath,
} from "#automation-core/config";
import { renderStageStepSummary } from "#automation-core/presentation";
import { EFFORT_LEVELS } from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { nonBlankString } from "./payload.ts";
import {
  DEFAULT_STAGE_ROUTING,
  loadWorkspaceConfig,
  MODEL_BY_LEVEL,
  readOptionalPayload,
  requireStagedFile,
  resolvePromptOrSchemaFile,
} from "./shared.ts";

const effortRank = (effort: string): number => (EFFORT_LEVELS as readonly string[]).indexOf(effort);

function resolveEffectiveEffort(
  baseEffort: string,
  escalationEffort: string,
  escalateOn: readonly string[],
  payload: Readonly<Record<string, unknown>>,
): string {
  if (!escalationEffort || escalateOn.length === 0) return baseEffort;
  const triggered =
    (typeof payload.escalate === "boolean" && payload.escalate) ||
    (typeof payload.failureReason === "string" && escalateOn.includes(payload.failureReason)) ||
    (typeof payload.escalationReason === "string" && escalateOn.includes(payload.escalationReason));
  if (!triggered) return baseEffort;
  return effortRank(escalationEffort) > effortRank(baseEffort) ? escalationEffort : baseEffort;
}

function handleResolveConfig(ctx: CommandExecutionContext): CommandResult {
  const { stage, payloadFile, payload: inlinePayload } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const { config, source } = loadWorkspaceConfig(ctx);
  const canonicalStage = stage ? normalizeStageKey(stage) : "";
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
  const defaultTier = defaults?.profile?.capabilityTier ?? "balanced";
  const defaultEffort = defaults?.effort ?? "medium";
  const defaultMaxTurns = defaults?.maxTurns ?? 25;
  const defaultPrompt = defaults?.prompt ?? "";

  const configuredBase = stageExec?.enabled ?? stagePolicy?.enabled ?? canonicalStage === "";
  const configured =
    configuredBase &&
    (nestedClassifier === undefined ||
      (nestedClassifier.enabled && nestedClassifier.mode !== "off"));
  const overrideProvider =
    nonBlankString(payload.provider)?.trim() ?? (process.env.AUTOMATION_PROVIDER ?? "").trim();
  const overrideHarness =
    nonBlankString(payload.harness)?.trim() ?? (process.env.AUTOMATION_HARNESS ?? "").trim();
  const rawProvider =
    overrideProvider ||
    stageExec?.provider ||
    getProviderMetadata(overrideHarness || stageExec?.harness || config.execution.defaultHarness)
      .id;
  const providerMeta = getProviderMetadata(rawProvider);
  const breaker = activeBreaker(providerMeta.id, resolveEffectiveSwitches(process.env));
  const enabled = configured && breaker === undefined;
  const harness =
    overrideHarness === ""
      ? overrideProvider === ""
        ? (stageExec?.harness ?? config.execution.defaultHarness)
        : providerMeta.defaultHarness
      : getProviderMetadata(overrideHarness).defaultHarness;
  const requestedTier = stageExec?.profile?.capabilityTier ?? defaultTier;
  const effectiveTier = resolveTierForAdapter(requestedTier, defaultTier);
  const preserveStageModel =
    !overrideProvider && !overrideHarness && stageExec?.model !== undefined;
  const model = (preserveStageModel ? stageExec.model : undefined) ?? MODEL_BY_LEVEL[effectiveTier];
  const escalateOn = stageExec?.escalateOn ?? defaults?.escalateOn ?? [];
  const escalationEffort = stageExec?.escalationEffort ?? defaults?.escalationEffort ?? "";
  const effort = resolveEffectiveEffort(
    stageExec?.effort ?? defaultEffort,
    escalationEffort,
    escalateOn,
    payload,
  );
  const maxTurns = stageExec?.maxTurns ?? defaultMaxTurns;
  const prompt = stageExec?.prompt ?? defaultPrompt;
  const simplifyTrigger = config.simplification.trigger;
  const prePushSimplify =
    stageExec?.prePushSimplify ??
    (canonicalStage === "work-implementation" && simplifyTrigger === "pre-review");
  const activeAuthorCooldownMinutes =
    stageExec?.activeAuthorCooldownMinutes ?? stagePolicy?.activeAuthorCooldownMinutes;
  const incrementalConfig =
    stageExec?.incremental ?? stagePolicy?.incremental ?? DEFAULT_STAGE_INCREMENTAL_CONFIG;
  const effectiveMode = nestedClassifier?.mode ?? stageExec?.mode ?? stagePolicy?.mode ?? "";
  const resolvedStageConfig = {
    stage: canonicalStage,
    enabled,
    mode: effectiveMode,
    provider: rawProvider,
    harness,
    model,
    effort,
    escalationEffort,
    escalateOn,
    maxTurns,
    prompt,
    incremental: incrementalConfig,
    ...(nestedClassifier === undefined
      ? {}
      : {
          confidenceThreshold: nestedClassifier.confidenceThreshold,
          allowScopeDeltaCarryForward: nestedClassifier.allowScopeDeltaCarryForward,
        }),
    ...(activeAuthorCooldownMinutes === undefined ? {} : { activeAuthorCooldownMinutes }),
  };
  const credentialEnv = providerMeta.defaultEnvVar;

  return {
    outputs: {
      "result-json": JSON.stringify(config),
      "stage-enabled": String(enabled),
      "stage-mode": effectiveMode,
      provider: rawProvider,
      harness,
      "provider-credential-env": credentialEnv,
      model,
      effort,
      "escalation-effort": escalationEffort,
      "escalate-on": JSON.stringify(escalateOn),
      "max-turns": String(maxTurns),
      prompt,
      "incremental-config": JSON.stringify(incrementalConfig),
      "stage-config": JSON.stringify(resolvedStageConfig),
      "pre-push-simplify": String(prePushSimplify),
      "inline-refine-enabled": String(config.implementation.inlineRefine.enabled),
      "pipeline-execution-mode": config.pipeline.executionMode,
      "pipeline-stage-order": JSON.stringify(config.pipeline.stageOrder),
      "investigation-enabled": String(config.investigation.enabled && breaker === undefined),
      "investigation-branch-prefix": config.investigation.branchPrefix,
      "discovery-cross-repo-read": String(config.discovery.crossRepoRead),
      "discovery-strict-clean-room": String(config.discovery.strictCleanRoom),
      "simplify-trigger": simplifyTrigger,
      "simplify-every-merges": String(config.simplification.everyMerges),
      "simplify-interval-hours": String(config.simplification.intervalHours),
      "work-admission-enabled": String(config.workAdmission.enabled),
      "work-admission-low-water": String(config.workAdmission.lowWater),
      "work-admission-high-water": String(config.workAdmission.highWater),
      "work-admission-bypass-tags": JSON.stringify(config.workAdmission.bypassTags),
      "work-admission-scope-memory-paths": JSON.stringify(config.workAdmission.scopeMemoryPaths),
      "telemetry-otel": String(config.telemetry.otel),
      "telemetry-sink": config.telemetry.sink,
      "reviewers-trusted-bots": JSON.stringify(config.reviewers.trustedBots),
      "check-tools": JSON.stringify(config.checks.tools),
      "checks-pre-pr-command": config.checks.prePrCommand ?? "",
      "active-author-cooldown-minutes":
        activeAuthorCooldownMinutes === undefined ? "" : String(activeAuthorCooldownMinutes),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: canonicalStage || "resolve-config",
      status: enabled ? "pass" : "skip",
      summary:
        breaker === undefined
          ? `Resolved automation configuration from ${source}`
          : `Not started: ${breaker} is on`,
      detailsBody: `model=${model}, effort=${effort}, maxTurns=${String(maxTurns)}`,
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
