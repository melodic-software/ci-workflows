/**
 * Config, prompt, and stage-DAG subcommands for `run-factory-core`.
 */

import process from "node:process";

import {
  AGENT_PROVIDER_IDS,
  CAPABILITY_TIER_NAMES,
  CAPABILITY_TIERS,
  PROVIDER_CREDENTIAL_ENV,
  planStageExecution,
  renderStageStepSummary,
  resolveTierForAdapter,
} from "#factory-core";
import {
  DEFAULT_STAGE_ROUTING,
  loadWorkspaceConfig,
  readOptionalPayload,
  resolvePromptOrSchemaFile,
} from "./shared.mjs";

const EFFORT_RANK = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
});

/**
 * Escalate stage effort (never downgrade) when the caller signals a matching escalation trigger.
 * @param {string} baseEffort
 * @param {string} escalationEffort
 * @param {readonly string[]} escalateOn
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
function resolveEffectiveEffort(
  baseEffort,
  escalationEffort,
  escalateOn,
  payload,
) {
  if (!escalationEffort || escalateOn.length === 0) return baseEffort;
  const triggered =
    payload.escalate === true ||
    (typeof payload.failureReason === "string" &&
      escalateOn.includes(payload.failureReason)) ||
    (typeof payload.escalationReason === "string" &&
      escalateOn.includes(payload.escalationReason));
  if (!triggered) return baseEffort;
  const baseRank =
    EFFORT_RANK[/** @type {keyof typeof EFFORT_RANK} */ (baseEffort)] ?? 0;
  const targetRank =
    EFFORT_RANK[/** @type {keyof typeof EFFORT_RANK} */ (escalationEffort)] ??
    0;
  return targetRank > baseRank ? escalationEffort : baseEffort;
}

/** @param {Record<string, any>} ctx */
function handleResolveConfig(ctx) {
  const {
    workspaceDir,
    configPath,
    stage,
    payloadFile,
    payload: inlinePayload,
  } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const promoteStaleVerifiers = Boolean(
    ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
  );
  const { config, source, promotions } = loadWorkspaceConfig(
    workspaceDir,
    configPath,
    { promoteStaleVerifiers },
  );
  const warn =
    typeof ctx.warn === "function"
      ? ctx.warn
      : (/** @type {string} */ message) => {
          process.stderr.write(`::warning::${message}\n`);
        };
  for (const promotion of promotions) {
    if (stage === "" || promotion.stage === stage) {
      warn(
        `Auto-promoted stale base ${source} verifier "${promotion.stage}" from "${promotion.fromModel}" (${promotion.fromTier}) to "${promotion.toModel}" (${promotion.toTier}) to satisfy verifier >= worker. Update ${source} on the default branch.`,
      );
    }
  }
  const stageToggle = stage ? config.stages[stage] : undefined;
  const stageRouting = stage ? config.routing.stages[stage] : undefined;
  const defaults =
    stage && Object.hasOwn(DEFAULT_STAGE_ROUTING, stage)
      ? DEFAULT_STAGE_ROUTING[
          /** @type {keyof typeof DEFAULT_STAGE_ROUTING} */ (stage)
        ]
      : {
          tier: CAPABILITY_TIER_NAMES.FAST,
          model: CAPABILITY_TIERS.fast,
          effort: "medium",
          maxTurns: 25,
          prompt: "",
        };
  const enabled = stageRouting?.enabled ?? stageToggle?.enabled ?? stage === "";
  const adapter = stageRouting?.adapter ?? config.routing.defaultAdapter;
  const tierResolution = resolveTierForAdapter({
    adapter,
    tier: defaults.tier,
    explicitModel: stageRouting?.model,
    defaultEffort: defaults.effort,
    explicitEffort: stageRouting?.effort,
  });
  const model = tierResolution.model;
  const escalateOn =
    stageRouting?.escalateOn ??
    ("escalateOn" in defaults ? defaults.escalateOn : []);
  const escalationEffort =
    tierResolution.supportsEffortFlag && "escalationEffort" in defaults
      ? defaults.escalationEffort
      : "";
  const effort = resolveEffectiveEffort(
    tierResolution.effort,
    escalationEffort,
    escalateOn,
    payload,
  );
  const maxTurns = stageRouting?.maxTurns ?? defaults.maxTurns;
  const prompt = stageRouting?.prompt ?? defaults.prompt;
  const prePushSimplify =
    stageRouting?.prePushSimplify ??
    (stage === "work" && config.conveyor.simplify.trigger === "pre-review"
      ? true
      : "prePushSimplify" in defaults
        ? Boolean(defaults.prePushSimplify)
        : false);
  const adapterCommand =
    stageRouting?.command && stageRouting.command.length > 0
      ? JSON.stringify(stageRouting.command)
      : "";
  const adapterCredentialEnv =
    PROVIDER_CREDENTIAL_ENV[adapter] ??
    PROVIDER_CREDENTIAL_ENV[AGENT_PROVIDER_IDS.CLAUDE];

  return {
    outputs: {
      "result-json": JSON.stringify(config),
      "stage-enabled": String(Boolean(enabled)),
      "stage-mode": String(stageRouting?.mode ?? ""),
      adapter: String(adapter),
      "adapter-command": adapterCommand,
      "adapter-credential-env": adapterCredentialEnv,
      model: String(model),
      effort: String(effort),
      "escalation-effort": String(escalationEffort),
      "escalate-on": JSON.stringify(escalateOn),
      "max-turns": String(maxTurns),
      prompt: String(prompt),
      "pre-push-simplify": String(Boolean(prePushSimplify)),
      "pipeline-execution-mode": String(config.pipeline.executionMode),
      "pipeline-stage-order": JSON.stringify(config.pipeline.stageOrder),
      "dossier-enabled": String(Boolean(config.conveyor.dossier.enabled)),
      "dossier-branch-prefix": String(config.conveyor.dossier.branchPrefix),
      "post-merge-simplify-every": String(
        config.conveyor.postMergeSimplifyEvery,
      ),
      "simplify-trigger": String(config.conveyor.simplify.trigger),
      "simplify-every-merges": String(config.conveyor.simplify.everyMerges),
      "simplify-interval-hours": String(config.conveyor.simplify.intervalHours),
      "conwip-enabled": String(Boolean(config.conveyor.conwip.enabled)),
      "conwip-low-water": String(config.conveyor.conwip.lowWater),
      "conwip-high-water": String(config.conveyor.conwip.highWater),
      "conwip-bypass-labels": JSON.stringify(
        config.conveyor.conwip.bypassLabels,
      ),
      "conwip-findings-threshold": String(
        config.conveyor.conwip.findingsBufferThreshold,
      ),
      "conwip-scope-memory-paths": JSON.stringify(
        config.conveyor.conwip.scopeMemoryPaths,
      ),
      "telemetry-otel": String(Boolean(config.telemetry.otel)),
      "telemetry-sink": String(config.telemetry.sink),
      "reviewers-trusted-bots": JSON.stringify(config.reviewers.trustedBots),
      "check-tools": JSON.stringify(config.checks.tools),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: stage || "resolve-config",
      status: enabled ? "pass" : "skip",
      summary: `Resolved factory configuration from ${source}`,
      metrics: {
        enabled: Boolean(enabled),
        model,
        effort,
        maxTurns,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleResolvePrompt(ctx) {
  const {
    workspaceDir,
    bundledRoot,
    promptFile,
    jsonSchemaFile,
    allowWorkspaceOverride,
  } = ctx;
  if (!promptFile) {
    throw new Error("resolve-prompt requires prompt-file");
  }
  const resolvedPrompt = resolvePromptOrSchemaFile(
    workspaceDir,
    bundledRoot,
    promptFile,
    { allowWorkspaceOverride },
  );
  const resolvedSchema = jsonSchemaFile
    ? resolvePromptOrSchemaFile(workspaceDir, bundledRoot, jsonSchemaFile, {
        allowWorkspaceOverride,
      })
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

/** @param {Record<string, any>} ctx */
function handlePlanStageDag(ctx) {
  const { workspaceDir, configPath, payloadFile, payload: inlinePayload } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const { config } = loadWorkspaceConfig(workspaceDir, configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const enabledStages = Array.isArray(payload.enabledStages)
    ? payload.enabledStages.filter((s) => typeof s === "string" && s !== "")
    : Object.entries(config.stages)
        .filter(([, toggle]) => toggle.enabled)
        .map(([name]) => name);
  const executionMode =
    payload.executionMode === "sync" || payload.executionMode === "parallel"
      ? payload.executionMode
      : config.pipeline.executionMode;
  const stageOrder = Array.isArray(payload.stageOrder)
    ? payload.stageOrder.filter((s) => typeof s === "string")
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

export const CONFIG_COMMANDS = [
  ["resolve-config", handleResolveConfig],
  ["resolve-prompt", handleResolvePrompt],
  ["plan-stage-dag", handlePlanStageDag],
];
