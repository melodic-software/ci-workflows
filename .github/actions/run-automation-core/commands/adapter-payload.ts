/**
 * Payload parsing and output formatting helpers for `run-automation-core` adapter subcommands.
 */

import { existsSync, readFileSync } from "node:fs";
import process from "node:process";

import {
  ALLOWED_EFFECTS,
  type AllowedEffect,
  type AuthMode,
  type CapabilityTier,
  type EffortLevel,
  inferWorkTypeForStage,
  isJudgedStageId,
  type JudgeProvenance,
  sha256Hex,
} from "#automation-core";
import {
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_MINUTES,
} from "#automation-core/agent-execution";
import { MODEL_CATALOG } from "#automation-core/config";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./payload.ts";

export { DEFAULT_MAX_TURNS, DEFAULT_TIMEOUT_MINUTES, inferWorkTypeForStage };

const MS_PER_MINUTE = 60_000;

export function toStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is string => typeof item === "string" && item !== "",
  );
}

export function mapCredentialKindToAuthMode(
  rawKind: unknown,
): AuthMode | undefined {
  if (typeof rawKind !== "string" || rawKind.trim() === "") return undefined;
  switch (rawKind.trim().toLowerCase()) {
    case "subscription":
    case "primary":
    case "fallback":
    case "oauth-secret":
    case "oidc":
    case "oidc-token":
      return "oauth-secret";
    case "api-key":
    case "metered-api-key":
      return "metered-api-key";
    case "self-hosted-none":
      return "self-hosted-none";
    default:
      return undefined;
  }
}

export function parseCapabilityTier(rawTier: unknown): CapabilityTier {
  if (rawTier === "frontier" || rawTier === "balanced" || rawTier === "fast") {
    return rawTier;
  }
  return "balanced";
}

export function parseEffortLevel(rawEffort: unknown): EffortLevel | undefined {
  if (
    rawEffort === "low" ||
    rawEffort === "medium" ||
    rawEffort === "high" ||
    rawEffort === "xhigh" ||
    rawEffort === "max"
  ) {
    return rawEffort;
  }
  return undefined;
}

const ALLOWED_EFFECT_SET = new Set<string>(ALLOWED_EFFECTS);

export function parseAllowedEffects(
  rawEffects: unknown,
): readonly AllowedEffect[] | undefined {
  if (!Array.isArray(rawEffects) || rawEffects.length === 0) {
    return undefined;
  }
  const filtered: AllowedEffect[] = [];
  for (const item of rawEffects) {
    if (typeof item === "string" && ALLOWED_EFFECT_SET.has(item.trim())) {
      filtered.push(item.trim() as AllowedEffect);
    }
  }
  return filtered.length > 0 ? filtered : undefined;
}

function splitNonEmptyLines(text: string | undefined): string[] {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseCommandArray(raw: unknown): readonly string[] | undefined {
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((p) => typeof p !== "string" || p.trim() === "")
    ) {
      throw new Error(
        "adapter-command must be a JSON array of non-empty strings",
      );
    }
    return parsed as readonly string[];
  }
  if (Array.isArray(raw) && raw.length > 0) {
    const filtered = raw.filter(
      (p): p is string => typeof p === "string" && p.trim() !== "",
    );
    return filtered.length > 0 ? filtered : undefined;
  }
  return undefined;
}

export function parsePluginDirs(raw: unknown): readonly string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.some((item) => typeof item !== "string" || item.trim() === "")
    ) {
      throw new Error("plugin-dirs must be a JSON array of non-empty strings");
    }
    return (parsed as readonly string[]).map((item) => item.trim());
  }
  return splitNonEmptyLines(trimmed);
}

export function readInvokePayload(
  ctx: CommandExecutionContext,
): Record<string, unknown> {
  if (ctx.payload !== undefined || ctx.payloadFile !== "") {
    return readPayload(ctx.payloadFile, ctx.payload);
  }
  const e = process.env;
  if (!e.AUTOMATION_INVOKE_PROVIDER_ID && !e.AUTOMATION_INVOKE_PROMPT_PATH) {
    return readPayload("", undefined);
  }
  const maxTurns = Number.parseInt(
    e.AUTOMATION_INVOKE_MAX_TURNS || String(DEFAULT_MAX_TURNS),
    10,
  );
  const timeoutMin = Number.parseInt(
    e.AUTOMATION_INVOKE_TIMEOUT_MINUTES || String(DEFAULT_TIMEOUT_MINUTES),
    10,
  );
  const fallbackReadyRaw = (e.AUTOMATION_INVOKE_FALLBACK_READY || "").trim();
  const sandbox = e.AUTOMATION_INVOKE_SANDBOX !== "false";
  const sandboxModeRaw = (e.AUTOMATION_INVOKE_SANDBOX_MODE || "").trim();
  const sandboxMode =
    sandboxModeRaw === "bwrap" || sandboxModeRaw === "external"
      ? sandboxModeRaw
      : sandbox
        ? "bwrap"
        : "external";
  const blockOutsideReads = e.AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS === "true";
  return {
    providerId: e.AUTOMATION_INVOKE_PROVIDER_ID || "claude",
    harness: e.AUTOMATION_INVOKE_HARNESS || "",
    command: parseCommandArray(e.AUTOMATION_INVOKE_ADAPTER_COMMAND),
    credentialKind: e.AUTOMATION_INVOKE_CREDENTIAL_KIND || "",
    credentialEnvVar: e.AUTOMATION_INVOKE_CREDENTIAL_ENV || "",
    promptPath: e.AUTOMATION_INVOKE_PROMPT_PATH || "",
    jsonSchemaPath: e.AUTOMATION_INVOKE_SCHEMA_PATH || "",
    workingDir: e.AUTOMATION_INVOKE_WORKING_DIR || ctx.workspaceDir,
    stage: e.AUTOMATION_INVOKE_STAGE || ctx.stage || "",
    role: e.AUTOMATION_INVOKE_ROLE || "",
    model: e.AUTOMATION_INVOKE_MODEL || "",
    effort: e.AUTOMATION_INVOKE_EFFORT || "",
    maxTurns:
      Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : DEFAULT_MAX_TURNS,
    timeoutMs:
      Number.isFinite(timeoutMin) && timeoutMin >= 1
        ? timeoutMin * MS_PER_MINUTE
        : DEFAULT_TIMEOUT_MINUTES * MS_PER_MINUTE,
    permissionMode: e.AUTOMATION_INVOKE_PERMISSION_MODE || "dontAsk",
    tools: splitNonEmptyLines(e.AUTOMATION_INVOKE_TOOLS),
    allowedTools: splitNonEmptyLines(e.AUTOMATION_INVOKE_ALLOWED_TOOLS),
    disallowedTools: splitNonEmptyLines(e.AUTOMATION_INVOKE_DISALLOWED_TOOLS),
    pluginDirs: parsePluginDirs(e.AUTOMATION_INVOKE_PLUGIN_DIRS),
    sandbox,
    sandboxMode,
    blockOutsideReads,
    trustedPromptsOnly: e.AUTOMATION_INVOKE_TRUSTED_PROMPTS_ONLY === "true",
    exportPatchOnSuccess: e.AUTOMATION_INVOKE_EXPORT_PATCH === "true",
    traceparent: e.AUTOMATION_INVOKE_TRACEPARENT || "",
    otelReceiver: e.AUTOMATION_INVOKE_OTEL_RECEIVER === "true",
    fallbackReady:
      fallbackReadyRaw === "next-credential" ||
      fallbackReadyRaw === "true" ||
      fallbackReadyRaw === "handoff-only",
  };
}

export interface AdapterResultFields {
  readonly resultJson: unknown;
  readonly outcome: string;
  readonly failureClass?: string | undefined;
  readonly handoff?: boolean | undefined;
  readonly handoffReason?: string | undefined;
  readonly resetsAt?: string | undefined;
  readonly turnsUsed?: number | undefined;
  readonly modelsUsed?: string | undefined;
  readonly credential?: string | undefined;
  readonly executionFile?: string | undefined;
  readonly executionFileClean?: boolean | undefined;
  readonly transcriptFile?: string | undefined;
  readonly otelFile?: string | undefined;
  readonly logFile?: string | undefined;
  readonly structuredOutputFile?: string | undefined;
  readonly runResultFile?: string | undefined;
}

export function formatAdapterResult(
  fields: AdapterResultFields,
): CommandResult {
  return Object.freeze({
    outputs: {
      "result-json": JSON.stringify(fields.resultJson),
      outcome: fields.outcome,
      "failure-class": fields.failureClass ?? "",
      handoff: String(Boolean(fields.handoff)),
      "handoff-reason": fields.handoffReason ?? "",
      "credential-resets": fields.resetsAt ?? "",
      "turns-used": String(fields.turnsUsed ?? 0),
      "models-used": fields.modelsUsed ?? "",
      credential: fields.credential ?? "",
      "execution-file": fields.executionFile ?? "",
      "execution-file-clean": String(Boolean(fields.executionFileClean)),
      "transcript-file": fields.transcriptFile ?? "",
      "otel-file": fields.otelFile ?? "",
      "log-file": fields.logFile ?? "",
      "structured-output-file": fields.structuredOutputFile ?? "",
      "run-result-file": fields.runResultFile ?? "",
    },
    summaryMarkdown: "",
  });
}

export function resolveJudgeProvenance(params: {
  readonly stage: string;
  readonly model: string;
  readonly promptPath: string;
  readonly jsonSchemaPath?: string | undefined;
  readonly explicitCatalogSha?: unknown;
  readonly explicitRubricHash?: unknown;
}): JudgeProvenance | undefined {
  const hasExplicit =
    typeof params.explicitCatalogSha === "string" &&
    typeof params.explicitRubricHash === "string";
  if (!isJudgedStageId(params.stage) && !hasExplicit) {
    return undefined;
  }
  const catalogSha =
    typeof params.explicitCatalogSha === "string" &&
    /^[0-9a-f]{40}$/iu.test(params.explicitCatalogSha)
      ? params.explicitCatalogSha.toLowerCase()
      : sha256Hex(JSON.stringify(MODEL_CATALOG)).slice(0, 40);
  const promptText =
    params.promptPath && existsSync(params.promptPath)
      ? readFileSync(params.promptPath, "utf8")
      : "";
  const schemaText =
    params.jsonSchemaPath && existsSync(params.jsonSchemaPath)
      ? readFileSync(params.jsonSchemaPath, "utf8")
      : "";
  const rubricHash =
    typeof params.explicitRubricHash === "string" &&
    /^[0-9a-f]{64}$/iu.test(params.explicitRubricHash)
      ? params.explicitRubricHash.toLowerCase()
      : sha256Hex(`${params.stage}\0${promptText}\0${schemaText}`);
  return Object.freeze({
    catalogSha,
    resolvedModelId: params.model || "catalog-default",
    rubricHash,
  });
}
