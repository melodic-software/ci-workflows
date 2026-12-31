import process from "node:process";

import { getProviderMetadata, type ProviderMetadata } from "#automation-core/agent-execution";
import {
  DEFAULT_STAGE_INCREMENTAL_CONFIG,
  resolveModelLevelForAdapter,
} from "#automation-core/config";
import {
  EFFORT_LEVELS,
  type HarnessId,
  type ModelLevel,
  type ResolvedAutomationConfig,
  SecurityGuardError,
  type StageExecutionConfig,
} from "#automation-core/types";

import { nonBlankString } from "./payload.ts";
import { type DEFAULT_STAGE_ROUTING, MODELS_BY_HARNESS } from "./shared.ts";
import type { TrustedSetup } from "./trusted-setup.ts";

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

interface ResolvedStageProviderHarness {
  readonly providerMeta: ProviderMetadata;
  readonly harness: HarnessId;
  readonly overridden: boolean;
}

function resolveStageHarnessFromStageConfig(
  config: ResolvedAutomationConfig,
  stageExec: StageExecutionConfig | undefined,
): HarnessId {
  if (stageExec?.harness !== undefined) {
    return stageExec.harness;
  }
  if (stageExec?.provider !== undefined) {
    return getProviderMetadata(stageExec.provider).defaultHarness;
  }
  return config.execution.defaultHarness;
}

export function resolveStageProviderAndHarness(params: {
  readonly config: ResolvedAutomationConfig;
  readonly stageExec: StageExecutionConfig | undefined;
  readonly canonicalStage: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): ResolvedStageProviderHarness {
  const overrideProvider =
    nonBlankString(params.payload.provider)?.trim() ??
    (process.env.AUTOMATION_PROVIDER ?? "").trim();
  const overrideHarness =
    nonBlankString(params.payload.harness)?.trim() ?? (process.env.AUTOMATION_HARNESS ?? "").trim();
  const fallbackHarness = resolveStageHarnessFromStageConfig(params.config, params.stageExec);
  const rawProvider =
    overrideProvider ||
    (overrideHarness === ""
      ? (params.stageExec?.provider ?? getProviderMetadata(fallbackHarness).id)
      : getProviderMetadata(overrideHarness).id);
  const providerMeta = getProviderMetadata(rawProvider);
  const harness: HarnessId =
    overrideHarness === ""
      ? overrideProvider === ""
        ? fallbackHarness
        : providerMeta.defaultHarness
      : getProviderMetadata(overrideHarness).defaultHarness;
  const harnessProviderId = getProviderMetadata(harness).id;
  if (harnessProviderId !== providerMeta.id) {
    throw new SecurityGuardError(
      "PROVIDER_HARNESS_MISMATCH",
      `provider "${rawProvider}" (${providerMeta.id}) does not match harness "${harness}" (${harnessProviderId})`,
    );
  }
  if (!params.config.execution.harnesses.includes(harness)) {
    throw new SecurityGuardError(
      "HARNESS_NOT_PERMITTED",
      `harness "${harness}" is not enabled in execution.harnesses for stage "${params.canonicalStage}"`,
    );
  }
  return { providerMeta, harness, overridden: harness !== fallbackHarness };
}

export function resolveStageModel(params: {
  readonly enabled: boolean;
  readonly harness: HarnessId;
  readonly overridden: boolean;
  readonly stageExec: StageExecutionConfig | undefined;
  readonly defaultLevel: ModelLevel;
  readonly payload: Readonly<Record<string, unknown>>;
}): string {
  const requestedLevel = params.stageExec?.profile?.capabilityTier ?? params.defaultLevel;
  const effectiveLevel = resolveModelLevelForAdapter(requestedLevel, params.defaultLevel);
  const preserveStageModel = !params.overridden && params.stageExec?.model !== undefined;
  const explicitModel =
    nonBlankString(params.payload.model)?.trim() ??
    (preserveStageModel ? params.stageExec?.model : undefined);
  return explicitModel ?? MODELS_BY_HARNESS[params.harness]?.[effectiveLevel] ?? "";
}

export function isStageConfigured(
  canonicalStage: string,
  stageExec: StageExecutionConfig | undefined,
  stagePolicyEnabled: boolean | undefined,
  nestedClassifier: { readonly enabled: boolean; readonly mode: string } | undefined,
): boolean {
  const configuredBase = stageExec?.enabled ?? stagePolicyEnabled ?? canonicalStage === "";
  if (!configuredBase) return false;
  return (
    nestedClassifier === undefined || (nestedClassifier.enabled && nestedClassifier.mode !== "off")
  );
}

export function resolveStageRuntimeSettings(params: {
  readonly config: ResolvedAutomationConfig;
  readonly canonicalStage: string;
  readonly stagePolicy: ResolvedAutomationConfig["stages"][string] | undefined;
  readonly stageExec: StageExecutionConfig | undefined;
  readonly nestedClassifier: { readonly mode: string } | undefined;
  readonly defaults: (typeof DEFAULT_STAGE_ROUTING)[string] | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}) {
  const escalateOn = params.stageExec?.escalateOn ?? params.defaults?.escalateOn ?? [];
  const escalationEffort =
    params.stageExec?.escalationEffort ?? params.defaults?.escalationEffort ?? "";
  return {
    escalateOn,
    escalationEffort,
    effort: resolveEffectiveEffort(
      params.stageExec?.effort ?? params.defaults?.effort ?? "medium",
      escalationEffort,
      escalateOn,
      params.payload,
    ),
    maxTurns: params.stageExec?.maxTurns ?? params.defaults?.maxTurns ?? 25,
    timeoutMinutes: params.stageExec?.timeoutMinutes ?? params.defaults?.timeoutMinutes,
    modelLevel: resolveModelLevelForAdapter(
      params.stageExec?.profile?.capabilityTier ??
        params.defaults?.profile?.capabilityTier ??
        "balanced",
      params.defaults?.profile?.capabilityTier ?? "balanced",
    ),
    prompt: params.stageExec?.prompt ?? params.defaults?.prompt ?? "",
    prePushSimplify:
      params.stageExec?.prePushSimplify ??
      (params.canonicalStage === "work-implementation" &&
        params.config.implementation.inlineRefine.enabled),
    activeAuthorCooldownMinutes:
      params.stageExec?.activeAuthorCooldownMinutes ??
      params.stagePolicy?.activeAuthorCooldownMinutes,
    incrementalConfig:
      params.stageExec?.incremental ??
      params.stagePolicy?.incremental ??
      DEFAULT_STAGE_INCREMENTAL_CONFIG,
    effectiveMode:
      params.nestedClassifier?.mode ?? params.stageExec?.mode ?? params.stagePolicy?.mode ?? "",
  };
}

export function buildResolvedConfigOutputs(params: {
  readonly config: ResolvedAutomationConfig;
  readonly canonicalStage: string;
  readonly enabled: boolean;
  readonly killSwitch: string | undefined;
  readonly effectiveMode: string;
  readonly providerMeta: ProviderMetadata;
  readonly harness: HarnessId;
  readonly model: string;
  readonly effort: string;
  readonly escalationEffort: string;
  readonly escalateOn: readonly string[];
  readonly maxTurns: number;
  readonly timeoutMinutes?: number | undefined;
  readonly modelLevel?: string | undefined;
  readonly prompt: string;
  readonly incrementalConfig: unknown;
  readonly prePushSimplify: boolean;
  readonly setup: TrustedSetup;
  readonly activeAuthorCooldownMinutes: number | undefined;
  readonly nestedClassifier:
    | { readonly confidenceThreshold: number; readonly allowScopeDeltaCarryForward: boolean }
    | undefined;
}): Record<string, string> {
  const resolvedStageConfig = {
    stage: params.canonicalStage,
    enabled: params.enabled,
    mode: params.effectiveMode,
    provider: params.providerMeta.id,
    harness: params.harness,
    model: params.model,
    effort: params.effort,
    escalationEffort: params.escalationEffort,
    escalateOn: params.escalateOn,
    maxTurns: params.maxTurns,
    ...(params.timeoutMinutes === undefined ? {} : { timeoutMinutes: params.timeoutMinutes }),
    ...(params.modelLevel === undefined ? {} : { modelLevel: params.modelLevel }),
    prompt: params.prompt,
    incremental: params.incrementalConfig,
    ...(params.nestedClassifier === undefined
      ? {}
      : {
          confidenceThreshold: params.nestedClassifier.confidenceThreshold,
          allowScopeDeltaCarryForward: params.nestedClassifier.allowScopeDeltaCarryForward,
        }),
    ...(params.activeAuthorCooldownMinutes === undefined
      ? {}
      : { activeAuthorCooldownMinutes: params.activeAuthorCooldownMinutes }),
  };

  return {
    "result-json": JSON.stringify(params.config),
    "stage-enabled": String(params.enabled),
    "stage-mode": params.effectiveMode,
    provider: params.providerMeta.id,
    harness: params.harness,
    "allowed-harnesses": JSON.stringify(params.config.execution.harnesses),
    "harness-settings": JSON.stringify(params.config.execution.harnessSettings),
    "provider-credential-env": params.providerMeta.defaultEnvVar,
    model: params.model,
    effort: params.effort,
    "escalation-effort": params.escalationEffort,
    "escalate-on": JSON.stringify(params.escalateOn),
    "max-turns": String(params.maxTurns),
    "timeout-minutes": params.timeoutMinutes === undefined ? "" : String(params.timeoutMinutes),
    "model-level": params.modelLevel ?? "",
    prompt: params.prompt,
    "incremental-config": JSON.stringify(params.incrementalConfig),
    "stage-config": JSON.stringify(resolvedStageConfig),
    "pre-push-simplify": String(params.prePushSimplify),
    "inline-refine-enabled": String(params.config.implementation.inlineRefine.enabled),
    "pipeline-execution-mode": params.config.pipeline.executionMode,
    "pipeline-stage-order": JSON.stringify(params.config.pipeline.stageOrder),
    "investigation-enabled": String(
      params.config.investigation.enabled && params.killSwitch === undefined,
    ),
    "investigation-branch-prefix": params.config.investigation.branchPrefix,
    evidence: JSON.stringify(params.config.evidence),
    "discovery-cross-repo-read": String(params.config.discovery.crossRepoRead),
    "ad-hoc-allowed-prefetch-hosts": JSON.stringify(
      params.config.capabilities["ad-hoc-agent"]?.allowedPrefetchHosts ?? [],
    ),
    "ad-hoc-allow-verify-shell": String(
      params.config.capabilities["ad-hoc-agent"]?.allowVerifyShell ?? true,
    ),
    "simplify-trigger": params.config.simplification.trigger,
    "simplify-every-merges": String(params.config.simplification.everyMerges),
    "simplify-interval-hours": String(params.config.simplification.intervalHours),
    "work-admission-enabled": String(params.config.workAdmission.enabled),
    "work-admission-low-water": String(params.config.workAdmission.lowWater),
    "work-admission-high-water": String(params.config.workAdmission.highWater),
    "work-admission-bypass-tags": JSON.stringify(params.config.workAdmission.bypassTags),
    "work-admission-scope-memory-paths": JSON.stringify(
      params.config.workAdmission.scopeMemoryPaths,
    ),
    "telemetry-otel": String(params.config.telemetry.otel),
    "telemetry-sink": params.config.telemetry.sink,
    "harness-problem-issues": params.config.telemetry.harnessProblemIssues.enabled
      ? JSON.stringify(params.config.telemetry.harnessProblemIssues)
      : "",
    "reviewers-trusted-bots": JSON.stringify(params.config.reviewers.trustedBots),
    "check-tools": JSON.stringify(params.config.checks.tools),
    "checks-pre-pr-command": params.config.checks.prePrCommand ?? "",
    "setup-pre-sandbox-command": params.setup.preSandboxCommand,
    "setup-pre-sandbox-script-sha256": params.setup.scriptSha256,
    "setup-trusted-ref": params.setup.trustedRef,
    "setup-install-playwright": String(params.setup.installPlaywright),
    "active-author-cooldown-minutes":
      params.activeAuthorCooldownMinutes === undefined
        ? ""
        : String(params.activeAuthorCooldownMinutes),
  };
}
