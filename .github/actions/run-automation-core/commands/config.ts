/**
 * Config, prompt, and stage-DAG subcommands for `run-automation-core`.
 */

import process from "node:process";

import { getProviderMetadata } from "#automation-core/agent-execution";
import { planStageExecution } from "#automation-core/capabilities/pull-request-review";
import {
  activeBreaker,
  DEFAULT_STAGE_INCREMENTAL_CONFIG,
  normalizeCapabilityTier,
  normalizeStageKey,
  requireCatalogModel,
  resolveCatalogModel,
  resolveEffectiveSwitches,
  resolveTierForAdapter,
  type StageExecutionConfig,
} from "#automation-core/config";
import { renderStageStepSummary } from "#automation-core/presentation";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  DEFAULT_STAGE_ROUTING,
  loadWorkspaceConfig,
  readOptionalPayload,
  resolvePromptOrSchemaFile,
} from "./shared.ts";

const EFFORT_RANK: Readonly<Record<string, number>> = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
});

function resolveEffectiveEffort(
  baseEffort: string,
  escalationEffort: string,
  escalateOn: readonly string[],
  payload: Readonly<Record<string, unknown>>,
): string {
  if (!escalationEffort || escalateOn.length === 0) return baseEffort;
  const triggered =
    (typeof payload.escalate === "boolean" && payload.escalate) ||
    (typeof payload.failureReason === "string" &&
      escalateOn.includes(payload.failureReason)) ||
    (typeof payload.escalationReason === "string" &&
      escalateOn.includes(payload.escalationReason));
  if (!triggered) return baseEffort;
  const baseRank = EFFORT_RANK[baseEffort] ?? 0;
  const targetRank = EFFORT_RANK[escalationEffort] ?? 0;
  return targetRank > baseRank ? escalationEffort : baseEffort;
}

function handleResolveConfig(ctx: CommandExecutionContext): CommandResult {
  const { stage, payloadFile, payload: inlinePayload } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const promoteStaleVerifiers = Boolean(
    ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
  );
  const { config, source, promotions } = loadWorkspaceConfig(ctx, {
    promoteStaleVerifiers,
  });
  const warn =
    typeof ctx.warn === "function"
      ? ctx.warn
      : (message: string) => {
          process.stderr.write(`::warning::${message}\n`);
        };
  for (const promotion of promotions) {
    if (stage === "" || promotion.stage === stage) {
      warn(
        `Auto-promoted stale base ${source} verifier "${promotion.stage}" from tier "${promotion.fromTier}" to "${promotion.toTier}": ${promotion.reason}`,
      );
    }
  }

  const canonicalStage = stage ? normalizeStageKey(stage) : "";
  const stagePolicy = canonicalStage
    ? config.stages[canonicalStage]
    : undefined;
  const stageExec = canonicalStage
    ? config.execution.stages[canonicalStage]
    : undefined;
  const nestedClassifier =
    canonicalStage === "merge-risk-classifier"
      ? (config.execution.stages["merge-risk"]?.semanticClassifier ??
        config.stages["merge-risk"]?.semanticClassifier)
      : undefined;
  const fallbackDefaults: StageExecutionConfig = {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 25,
    prompt: "",
    schema: "",
  };
  const defaults =
    canonicalStage && Object.hasOwn(DEFAULT_STAGE_ROUTING, canonicalStage)
      ? (DEFAULT_STAGE_ROUTING[canonicalStage] ?? fallbackDefaults)
      : fallbackDefaults;
  const defaultTier = defaults.profile?.capabilityTier ?? "balanced";
  const defaultModel = requireCatalogModel({
    tier: defaultTier,
    harness: "claude-code",
  }).id;
  const defaultEffort = defaults.effort ?? "medium";
  const defaultMaxTurns = defaults.maxTurns ?? 25;
  const defaultPrompt = defaults.prompt ?? "";

  const configuredBase =
    stageExec?.enabled ?? stagePolicy?.enabled ?? canonicalStage === "";
  const configured =
    configuredBase &&
    (nestedClassifier === undefined ||
      (nestedClassifier.enabled && nestedClassifier.mode !== "off"));
  const overrideProvider =
    typeof payload.provider === "string" && payload.provider.trim() !== ""
      ? payload.provider.trim()
      : (process.env.AUTOMATION_PROVIDER ?? "").trim();
  const overrideHarness =
    typeof payload.harness === "string" && payload.harness.trim() !== ""
      ? payload.harness.trim()
      : (process.env.AUTOMATION_HARNESS ?? "").trim();
  const rawProvider =
    overrideProvider ||
    stageExec?.provider ||
    getProviderMetadata(
      overrideHarness || stageExec?.harness || config.execution.defaultHarness,
    ).id;
  const providerMeta = getProviderMetadata(rawProvider);
  const breaker = activeBreaker(
    providerMeta.id,
    resolveEffectiveSwitches(process.env),
  );
  const enabled = configured && breaker === undefined;
  const harness =
    overrideHarness !== ""
      ? getProviderMetadata(overrideHarness).defaultHarness
      : overrideProvider !== ""
        ? providerMeta.defaultHarness
        : (stageExec?.harness ?? config.execution.defaultHarness);
  const requestedTier =
    normalizeCapabilityTier(stageExec?.profile?.capabilityTier ?? "") ??
    defaultTier;
  const effectiveTier = resolveTierForAdapter(requestedTier, defaultTier);
  const preserveStageModel =
    !overrideProvider && !overrideHarness && stageExec?.model !== undefined;
  const catalogEntry = resolveCatalogModel({
    ...(preserveStageModel ? { modelId: stageExec.model } : {}),
    tier: effectiveTier,
    provider: providerMeta.id,
    harness,
  });
  const model =
    (preserveStageModel ? stageExec.model : undefined) ??
    catalogEntry?.id ??
    defaultModel;
  const escalateOn = stageExec?.escalateOn ?? defaults.escalateOn ?? [];
  const configuredEscalationEffort =
    stageExec?.escalationEffort ?? defaults.escalationEffort;
  const escalationEffort =
    (catalogEntry?.supportsEffort ?? true) && configuredEscalationEffort
      ? configuredEscalationEffort
      : "";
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
    (canonicalStage === "work-implementation" &&
      simplifyTrigger === "pre-review");
  const adapterCommand =
    stageExec?.command && stageExec.command.length > 0
      ? JSON.stringify(stageExec.command)
      : "";
  const incrementalConfig =
    stageExec?.incremental ??
    stagePolicy?.incremental ??
    DEFAULT_STAGE_INCREMENTAL_CONFIG;
  const effectiveMode = String(
    nestedClassifier?.mode ?? stageExec?.mode ?? stagePolicy?.mode ?? "",
  );
  const resolvedStageConfig = {
    stage: canonicalStage,
    enabled: Boolean(enabled),
    mode: effectiveMode,
    provider: String(rawProvider),
    harness: String(harness),
    adapterCommand,
    model: String(model),
    effort: String(effort),
    escalationEffort: String(escalationEffort),
    escalateOn,
    maxTurns,
    prompt: String(prompt),
    incremental: incrementalConfig,
    ...(nestedClassifier !== undefined
      ? {
          confidenceThreshold: nestedClassifier.confidenceThreshold,
          allowScopeDeltaCarryForward:
            nestedClassifier.allowScopeDeltaCarryForward,
        }
      : {}),
  };
  const credentialEnv = providerMeta.defaultEnvVar;

  return {
    outputs: {
      "result-json": JSON.stringify(config),
      "stage-enabled": String(Boolean(enabled)),
      "stage-mode": effectiveMode,
      provider: String(rawProvider),
      harness: String(harness),
      "adapter-command": adapterCommand,
      "provider-credential-env": String(credentialEnv),
      model: String(model),
      effort: String(effort),
      "escalation-effort": String(escalationEffort),
      "escalate-on": JSON.stringify(escalateOn),
      "max-turns": String(maxTurns),
      prompt: String(prompt),
      "incremental-config": JSON.stringify(incrementalConfig),
      "stage-config": JSON.stringify(resolvedStageConfig),
      "pre-push-simplify": String(Boolean(prePushSimplify)),
      "inline-refine-enabled": String(
        Boolean(config.implementation.inlineRefine.enabled),
      ),
      "pipeline-execution-mode": String(config.pipeline.executionMode),
      "pipeline-stage-order": JSON.stringify(config.pipeline.stageOrder),
      "investigation-enabled": String(
        Boolean(config.investigation.enabled) && breaker === undefined,
      ),
      "investigation-branch-prefix": String(config.investigation.branchPrefix),
      "simplify-trigger": String(simplifyTrigger),
      "simplify-every-merges": String(config.simplification.everyMerges),
      "simplify-interval-hours": String(config.simplification.intervalHours),
      "work-admission-enabled": String(Boolean(config.workAdmission.enabled)),
      "work-admission-low-water": String(config.workAdmission.lowWater),
      "work-admission-high-water": String(config.workAdmission.highWater),
      "work-admission-bypass-tags": JSON.stringify(
        config.workAdmission.bypassTags,
      ),
      "work-admission-scope-memory-paths": JSON.stringify(
        config.workAdmission.scopeMemoryPaths,
      ),
      "telemetry-otel": String(Boolean(config.telemetry.otel)),
      "telemetry-sink": String(config.telemetry.sink),
      "reviewers-trusted-bots": JSON.stringify(config.reviewers.trustedBots),
      "check-tools": JSON.stringify(config.checks.tools),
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

function handleResolvePrompt(ctx: CommandExecutionContext): CommandResult {
  const { promptFile, jsonSchemaFile } = ctx;
  if (!promptFile) {
    throw new Error("resolve-prompt requires prompt-file");
  }
  const resolvedPrompt = resolvePromptOrSchemaFile(ctx, promptFile);
  const resolvedSchema = jsonSchemaFile
    ? resolvePromptOrSchemaFile(ctx, jsonSchemaFile)
    : "";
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
  const { config } = loadWorkspaceConfig(ctx, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const enabledStages = Array.isArray(payload.enabledStages)
    ? payload.enabledStages.filter(
        (s): s is string => typeof s === "string" && s !== "",
      )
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

export const CONFIG_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["resolve-config", handleResolveConfig],
  ["resolve-prompt", handleResolvePrompt],
  ["plan-stage-dag", handlePlanStageDag],
];
