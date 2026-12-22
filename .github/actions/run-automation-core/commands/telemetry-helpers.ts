/**
 * Pure normalization and trace-input helpers for `telemetry.ts`.
 */

import process from "node:process";

import {
  getProviderMetadata,
  PROVIDER_GEN_AI_SYSTEM,
} from "#automation-core/agent-execution";
import type {
  KpiRunSample,
  TelemetrySampleExtended,
} from "#automation-core/capabilities/telemetry-analysis";
import {
  deriveTraceContext,
  parseTraceparent,
  sanitizeClosedToken,
  sanitizeCredentialName,
} from "#automation-core/telemetry";
import {
  HARNESS_IDS,
  type HarnessId,
  PROVIDER_IDS,
  type ProviderId,
} from "#automation-core/types";
import type { CommandExecutionContext } from "./batch.ts";
import { sanitizeTelemetryHarnessProblems } from "./harness-problems.ts";

export { sanitizeTelemetryHarnessProblems };

function extractHarnessProblems(rec: Readonly<Record<string, unknown>>): {
  readonly harnessProblemsCount?: number | undefined;
  readonly harnessProblems?: readonly string[] | undefined;
} {
  const harnessProblems = sanitizeTelemetryHarnessProblems(
    Array.isArray(rec.harnessProblems)
      ? rec.harnessProblems
      : rec.harness_problems,
  );
  const explicitCount =
    optionalNonNegInt(rec.harnessProblemsCount) ??
    (typeof rec.harnessProblems === "number"
      ? optionalNonNegInt(rec.harnessProblems)
      : undefined);
  const harnessProblemsCount =
    explicitCount !== undefined || harnessProblems !== undefined
      ? Math.max(explicitCount ?? 0, harnessProblems?.length ?? 0)
      : undefined;
  return {
    ...(harnessProblemsCount !== undefined ? { harnessProblemsCount } : {}),
    ...(harnessProblems !== undefined ? { harnessProblems } : {}),
  };
}

export function stringField(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

export function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalNonNegInt(value: unknown): number | undefined {
  const num = optionalFiniteNumber(value);
  return num !== undefined && num >= 0 ? Math.trunc(num) : undefined;
}

export interface NormalizedTelemetryMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly hasUsage: boolean;
  readonly turnsUsed: number;
  readonly hasTurns: boolean;
  readonly maxTurns?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly primaryModel: string;
  readonly effectiveModels: readonly string[];
  readonly sanitizedCredential: string;
  readonly harnessProblemsCount?: number | undefined;
  readonly harnessProblems?: readonly string[] | undefined;
}

export function normalizeTelemetryMetrics(
  payload: Readonly<Record<string, unknown>>,
  credentialSecretName: string,
): NormalizedTelemetryMetrics {
  const modelsList = Array.isArray(payload.models)
    ? payload.models.filter(
        (m): m is string => typeof m === "string" && m.trim() !== "",
      )
    : [];
  const explicitModel = stringField(payload.model).trim();
  const primaryModel = explicitModel || modelsList[0] || "unknown";
  const effectiveModels =
    modelsList.length > 0 ? modelsList : explicitModel ? [explicitModel] : [];
  const rawInputTokens = optionalNonNegInt(payload.inputTokens);
  const rawOutputTokens = optionalNonNegInt(payload.outputTokens);
  const cacheReadTokens = optionalNonNegInt(payload.cacheReadTokens);
  const cacheWriteTokens = optionalNonNegInt(payload.cacheCreationTokens);
  const rawTurns = optionalNonNegInt(payload.turns);
  const maxTurns = optionalNonNegInt(payload.maxTurns);
  const rawCostUsd = optionalFiniteNumber(payload.costUsd);
  const costUsd =
    rawCostUsd !== undefined && rawCostUsd >= 0 ? rawCostUsd : undefined;
  return {
    inputTokens: rawInputTokens ?? 0,
    outputTokens: rawOutputTokens ?? 0,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    hasUsage:
      rawInputTokens !== undefined ||
      rawOutputTokens !== undefined ||
      cacheReadTokens !== undefined ||
      cacheWriteTokens !== undefined,
    turnsUsed: rawTurns ?? 0,
    hasTurns: rawTurns !== undefined,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    primaryModel,
    effectiveModels,
    sanitizedCredential: credentialSecretName
      ? sanitizeCredentialName(credentialSecretName)
      : "",
    ...extractHarnessProblems(payload),
  };
}

export function resolveTraceInputs(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
): {
  readonly parentTraceparent: string;
  readonly runId: string;
  readonly runAttempt: number;
  readonly stage: string;
  readonly capability: string;
} {
  const stage =
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : ctx.stage || "automation";
  const capability =
    typeof payload.capability === "string" && payload.capability !== ""
      ? payload.capability
      : stage;
  const parentTraceparent =
    typeof payload.parentTraceparent === "string" &&
    payload.parentTraceparent !== ""
      ? payload.parentTraceparent
      : ctx.traceparent || process.env.AUTOMATION_TRACEPARENT || "";
  const runId = stringField(payload.runId, process.env.GITHUB_RUN_ID || "1");
  const rawAttempt = stringField(
    payload.runAttempt,
    process.env.GITHUB_RUN_ATTEMPT || "1",
  );
  const parsedAttempt = Number.parseInt(rawAttempt, 10);
  const runAttempt =
    Number.isInteger(parsedAttempt) && parsedAttempt >= 1 ? parsedAttempt : 1;
  return { parentTraceparent, runId, runAttempt, stage, capability };
}

export function toKpiStatus(taskResult: string): KpiRunSample["status"] {
  if (taskResult === "success") return "pass";
  if (taskResult === "skipped") return "skip";
  return "fail";
}

export function normalizeExtraKpiSample(
  raw: unknown,
  fallbackRunId: string,
  fallbackStage: string,
): KpiRunSample | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const statusRaw = stringField(rec.status || rec.outcome, "pass");
  const status: KpiRunSample["status"] =
    statusRaw === "pass" || statusRaw === "success"
      ? "pass"
      : statusRaw === "skip" || statusRaw === "skipped"
        ? "skip"
        : statusRaw === "hold"
          ? "hold"
          : "fail";
  return {
    runId: stringField(rec.runId, fallbackRunId),
    stageId: stringField(rec.stageId || rec.stage, fallbackStage),
    status,
    durationMs: optionalFiniteNumber(rec.durationMs) ?? 0,
    costUsd: optionalFiniteNumber(rec.costUsd) ?? 0,
    inputTokens: optionalFiniteNumber(rec.inputTokens) ?? 0,
    outputTokens: optionalFiniteNumber(rec.outputTokens) ?? 0,
    cacheReadTokens: optionalFiniteNumber(rec.cacheReadTokens) ?? 0,
  };
}

export function resolveTelemetryUrls(params: {
  readonly repository: string;
  readonly runId: string;
  readonly entityKind: string;
  readonly entityId: string;
  readonly serverUrl?: string;
  readonly explicitRunUrl?: string;
  readonly explicitEntityUrl?: string;
}): { readonly runUrl: string; readonly entityUrl: string } {
  const cleanServer =
    (params.serverUrl ?? "").trim().replace(/\/+$/u, "") ||
    "https://github.com";
  const cleanRepo = params.repository.trim();
  const repoBase =
    cleanRepo && cleanRepo !== "unknown/repo"
      ? `${cleanServer}/${cleanRepo}`
      : cleanServer;
  const runUrl =
    (params.explicitRunUrl ?? "").trim() ||
    `${repoBase}/actions/runs/${encodeURIComponent(params.runId || "1")}`;
  const explicitEntity = (params.explicitEntityUrl ?? "").trim();
  if (explicitEntity) {
    return { runUrl, entityUrl: explicitEntity };
  }
  const cleanId = params.entityId.trim();
  if (cleanId && params.entityKind === "pr") {
    return {
      runUrl,
      entityUrl: `${repoBase}/pull/${encodeURIComponent(cleanId)}`,
    };
  }
  if (cleanId && params.entityKind === "issue") {
    return {
      runUrl,
      entityUrl: `${repoBase}/issues/${encodeURIComponent(cleanId)}`,
    };
  }
  return { runUrl, entityUrl: runUrl };
}

const PROVIDER_ALIASES: Readonly<Record<string, ProviderId>> = Object.freeze({
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
  "gcp.vertex_ai": "google",
  custom: "custom-command",
});

function inferProviderId(
  explicit: string,
  explicitSystem: string,
  primaryModel: string,
  credentialSecretName: string,
): ProviderId {
  const candidates = [
    explicit.trim().toLowerCase(),
    explicitSystem.trim().toLowerCase(),
  ];
  for (const token of candidates) {
    if (!token) continue;
    const aliased = PROVIDER_ALIASES[token] ?? token;
    if ((PROVIDER_IDS as readonly string[]).includes(aliased)) {
      return aliased as ProviderId;
    }
  }
  const model = primaryModel.trim().toLowerCase();
  if (model.includes("gemini")) return "google";
  if (/(?:^gpt-|^o[134]-|codex)/u.test(model)) return "openai";
  if (model.includes("claude")) return "anthropic";
  const cred = credentialSecretName.trim().toUpperCase();
  if (cred.includes("GEMINI")) return "google";
  if (cred.includes("OPENAI") || cred.includes("CODEX")) return "openai";
  if (cred.includes("CUSTOM")) return "custom-command";
  return "anthropic";
}

export function resolveTelemetryProviderAndHarness(params: {
  readonly explicitProvider: string;
  readonly explicitProviderSystem: string;
  readonly explicitHarness: string;
  readonly primaryModel: string;
  readonly credentialSecretName: string;
}): {
  readonly provider: ProviderId;
  readonly genAiSystem: string;
  readonly harness: HarnessId;
} {
  const provider = inferProviderId(
    params.explicitProvider,
    params.explicitProviderSystem,
    params.primaryModel,
    params.credentialSecretName,
  );
  const genAiSystem =
    params.explicitProviderSystem.trim() ||
    PROVIDER_GEN_AI_SYSTEM[provider] ||
    provider;
  const fallbackHarness = getProviderMetadata(provider).defaultHarness;
  const harness: HarnessId = params.explicitHarness.trim()
    ? sanitizeClosedToken(params.explicitHarness, HARNESS_IDS, fallbackHarness)
    : fallbackHarness;
  return { provider, genAiSystem, harness };
}

/** Normalize raw run/PR/lifecycle record into an extended Zero-LLM telemetry sample. */
export function normalizeExtendedTelemetrySample(
  raw: unknown,
  fallbackRunId: string,
  fallbackStage: string,
): TelemetrySampleExtended | null {
  const base = normalizeExtraKpiSample(raw, fallbackRunId, fallbackStage);
  if (base === null) return null;
  const rec = raw as Record<string, unknown>;
  const leadTimeMs = optionalFiniteNumber(rec.leadTimeMs);
  const recoveryTimeMs = optionalFiniteNumber(rec.recoveryTimeMs);
  const fixupCommitCount = optionalFiniteNumber(rec.fixupCommitCount);
  return {
    ...base,
    ...(typeof rec.mergedDeployment === "boolean"
      ? { mergedDeployment: rec.mergedDeployment }
      : {}),
    ...(typeof rec.changeFailed === "boolean"
      ? { changeFailed: rec.changeFailed }
      : {}),
    ...(leadTimeMs !== undefined ? { leadTimeMs } : {}),
    ...(recoveryTimeMs !== undefined ? { recoveryTimeMs } : {}),
    ...(typeof rec.unblockAttempt === "boolean"
      ? { unblockAttempt: rec.unblockAttempt }
      : {}),
    ...(fixupCommitCount !== undefined ? { fixupCommitCount } : {}),
    ...(typeof rec.failureClass === "string" && rec.failureClass !== ""
      ? { failureClass: rec.failureClass }
      : {}),
    ...(typeof rec.stopReason === "string" && rec.stopReason !== ""
      ? { stopReason: rec.stopReason }
      : {}),
    ...(typeof rec.handoffReason === "string" && rec.handoffReason !== ""
      ? { handoffReason: rec.handoffReason }
      : {}),
    ...(typeof rec.fallbackReason === "string" && rec.fallbackReason !== ""
      ? { fallbackReason: rec.fallbackReason }
      : {}),
    ...(typeof rec.timestampIso === "string" && rec.timestampIso !== ""
      ? { timestampIso: rec.timestampIso }
      : {}),
    ...extractHarnessProblems(rec),
  };
}

/** Resolve W3C trace context with unique child span derivation per (stage, legId/partitionId). */
export function resolveScopedTrace(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
  alwaysDeriveChild: boolean,
) {
  const inputs = resolveTraceInputs(ctx, payload);
  const legId = stringField(payload.legId).trim();
  const partitionId = (
    stringField(
      payload.partitionId,
      process.env.AUTOMATION_PARTITION_ID || "",
    ) || legId
  ).trim();
  const trace = deriveTraceContext({
    ...(inputs.parentTraceparent
      ? { traceparent: inputs.parentTraceparent }
      : {}),
    runId: inputs.runId,
    runAttempt: inputs.runAttempt,
    stage: inputs.stage,
    ...(legId ? { legId } : {}),
    ...(partitionId ? { partitionId } : {}),
    ...(inputs.parentTraceparent && (alwaysDeriveChild || legId || partitionId)
      ? { deriveChildSpan: true }
      : {}),
  });
  const parentSpanId = parseTraceparent(inputs.parentTraceparent)?.spanId ?? "";
  return { ...inputs, legId, partitionId, trace, parentSpanId };
}
