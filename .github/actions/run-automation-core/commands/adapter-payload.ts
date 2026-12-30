import { existsSync, readFileSync } from "node:fs";
import process from "node:process";

import { DEFAULT_MAX_TURNS, DEFAULT_TIMEOUT_MINUTES } from "#automation-core/agent-execution";
import { readOutputSchema } from "#automation-core/runtime";
import { sha256Hex } from "#automation-core/telemetry";
import {
  ALLOWED_EFFECTS,
  type AllowedEffect,
  type AuthMode,
  DEFAULT_MODEL_LEVEL,
  EFFORT_LEVELS,
  type EffortLevel,
  type HarnessId,
  isJudgedStageId,
  type JudgeProvenance,
  MODEL_LEVELS,
  type ModelLevel,
  SecurityGuardError,
} from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./payload.ts";
import { MODELS_BY_HARNESS } from "./shared.ts";

export { toNonEmptyStrings as toStringArray } from "./payload.ts";

const MS_PER_MINUTE = 60_000;

export function mapCredentialKindToAuthMode(rawKind: unknown): AuthMode | undefined {
  const kind = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
  if (["subscription", "primary", "fallback", "oauth-secret", "oidc", "oidc-token"].includes(kind))
    return "oauth-secret";
  if (kind === "api-key" || kind === "metered-api-key") return "metered-api-key";
  return kind === "self-hosted-none" ? "self-hosted-none" : undefined;
}

export function parseModelLevel(rawLevel: unknown): ModelLevel {
  return MODEL_LEVELS.find((level) => level === rawLevel) ?? DEFAULT_MODEL_LEVEL;
}

export function parseEffortLevel(rawEffort: unknown): EffortLevel | undefined {
  return EFFORT_LEVELS.find((level) => level === rawEffort);
}

const ALLOWED_EFFECT_SET = new Set<string>(ALLOWED_EFFECTS);

function parseJsonEffectsArray(trimmed: string): readonly unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new SecurityGuardError(
      "INVALID_ALLOWED_EFFECTS",
      `allowedEffects must be a JSON array or delimited list of valid effects (got invalid JSON)`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new SecurityGuardError(
      "INVALID_ALLOWED_EFFECTS",
      `allowedEffects JSON must be an array of valid effects`,
    );
  }
  return parsed;
}

function rawEffectsToList(rawEffects: unknown): readonly unknown[] | undefined {
  if (rawEffects === undefined || rawEffects === null) return undefined;
  if (Array.isArray(rawEffects)) return rawEffects.length > 0 ? rawEffects : undefined;
  if (typeof rawEffects !== "string") {
    throw new SecurityGuardError(
      "INVALID_ALLOWED_EFFECTS",
      `allowedEffects must be an array or string of valid effects`,
    );
  }
  const trimmed = rawEffects.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return parseJsonEffectsArray(trimmed);
  }
  return trimmed
    .split(/[\r\n,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function parseAllowedEffects(rawEffects: unknown): readonly AllowedEffect[] | undefined {
  const items = rawEffectsToList(rawEffects);
  if (items === undefined) return undefined;
  if (items.length === 0) return undefined;
  const validated: AllowedEffect[] = [];
  for (const item of items) {
    if (typeof item !== "string" || !ALLOWED_EFFECT_SET.has(item.trim())) {
      throw new SecurityGuardError(
        "INVALID_ALLOWED_EFFECTS",
        `unknown allowedEffects entry ${JSON.stringify(item)}; allowed: ${ALLOWED_EFFECTS.join(", ")}`,
      );
    }
    validated.push(item.trim() as AllowedEffect);
  }
  return validated;
}

export function parseExtraEnv(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    try {
      candidate = JSON.parse(trimmed) as unknown;
    } catch {
      throw new SecurityGuardError("INVALID_EXTRA_ENV", "extraEnv must be valid JSON");
    }
  }
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new SecurityGuardError(
      "INVALID_EXTRA_ENV",
      "extraEnv must be a JSON object mapping string keys to string values",
    );
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new SecurityGuardError(
        "INVALID_EXTRA_ENV",
        `extraEnv value for "${key}" must be a string`,
      );
    }
    result[key] = value;
  }
  return Object.keys(result).length > 0 ? Object.freeze(result) : undefined;
}

function parsePositiveIntOrDefault(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/u.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function parsePositiveInteger(raw: unknown, name = "value"): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  let parsed: number;
  if (typeof raw === "number") {
    parsed = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    if (!/^\d+$/u.test(trimmed))
      throw new SecurityGuardError(
        "INVALID_POSITIVE_INTEGER",
        `${name} must be a positive integer (got ${JSON.stringify(raw)})`,
      );
    parsed = Number(trimmed);
  } else {
    throw new SecurityGuardError(
      "INVALID_POSITIVE_INTEGER",
      `${name} must be a positive integer (got ${JSON.stringify(raw)})`,
    );
  }
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new SecurityGuardError(
      "INVALID_POSITIVE_INTEGER",
      `${name} must be a positive integer >= 1 (got ${JSON.stringify(raw)})`,
    );
  return parsed;
}

export function parseStrictBoolean(raw: unknown, name: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  throw new SecurityGuardError(
    "INVALID_SECURITY_SWITCH",
    `${name} must be boolean true/false or "true"/"false" (got ${JSON.stringify(raw)})`,
  );
}

function splitNonEmptyLines(text: string | undefined): string[] {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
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

function envString(env: NodeJS.ProcessEnv, key: string, fallback = ""): string {
  return env[key] || fallback;
}

function readInvokeTimingAndSandbox(e: NodeJS.ProcessEnv): Record<string, unknown> {
  const maxTurns = parsePositiveIntOrDefault(e.AUTOMATION_INVOKE_MAX_TURNS, DEFAULT_MAX_TURNS);
  const timeoutMin = parsePositiveIntOrDefault(
    e.AUTOMATION_INVOKE_TIMEOUT_MINUTES,
    DEFAULT_TIMEOUT_MINUTES,
  );
  const sandbox = e.AUTOMATION_INVOKE_SANDBOX !== "false";
  const rawMode = (e.AUTOMATION_INVOKE_SANDBOX_MODE ?? "").trim();
  const sandboxMode =
    rawMode === "bwrap" || rawMode === "external" ? rawMode : sandbox ? "bwrap" : "external";
  const fallbackRaw = (e.AUTOMATION_INVOKE_FALLBACK_READY ?? "").trim();
  return {
    maxTurns,
    timeoutMs: timeoutMin * MS_PER_MINUTE,
    maxOutputBytes: parsePositiveInteger(
      e.AUTOMATION_INVOKE_MAX_OUTPUT_BYTES,
      "AUTOMATION_INVOKE_MAX_OUTPUT_BYTES",
    ),
    sandbox,
    sandboxMode,
    blockOutsideReads: parseStrictBoolean(
      e.AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS,
      "AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS",
    ),
    strictIsolation: parseStrictBoolean(
      e.AUTOMATION_INVOKE_STRICT_ISOLATION,
      "AUTOMATION_INVOKE_STRICT_ISOLATION",
    ),
    verifyIsolation: parseStrictBoolean(
      e.AUTOMATION_INVOKE_VERIFY_ISOLATION,
      "AUTOMATION_INVOKE_VERIFY_ISOLATION",
    ),
    lockFileCommands: parseStrictBoolean(
      e.AUTOMATION_INVOKE_LOCK_FILE_COMMANDS,
      "AUTOMATION_INVOKE_LOCK_FILE_COMMANDS",
    ),
    managedSettingsPath: envString(e, "AUTOMATION_INVOKE_MANAGED_SETTINGS_PATH"),
    cliDir: envString(e, "AUTOMATION_INVOKE_CLI_DIR"),
    trustedPromptsOnly: e.AUTOMATION_INVOKE_TRUSTED_PROMPTS_ONLY === "true",
    exportPatchOnSuccess: e.AUTOMATION_INVOKE_EXPORT_PATCH === "true",
    liveLog: e.AUTOMATION_INVOKE_LIVE_LOG === "true",
    writeLogFile: e.AUTOMATION_INVOKE_WRITE_LOG_FILE === "true",
    writeTranscriptJson: e.AUTOMATION_INVOKE_WRITE_TRANSCRIPT_JSON === "true",
    otelReceiver: e.AUTOMATION_INVOKE_OTEL_RECEIVER === "true",
    fallbackReady:
      fallbackRaw === "next-credential" || fallbackRaw === "true" || fallbackRaw === "handoff-only",
  };
}

function parseInvokeTools(value: string | undefined): string[] | undefined {
  const tools = value?.trim();
  if (!tools) return undefined;
  return tools === "[]" ? [] : splitNonEmptyLines(tools);
}

export function readInvokePayload(ctx: CommandExecutionContext): Record<string, unknown> {
  if (ctx.payload !== undefined || ctx.payloadFile !== "") {
    return readPayload(ctx.payloadFile, ctx.payload);
  }
  const e = process.env;
  if (!e.AUTOMATION_INVOKE_PROVIDER_ID && !e.AUTOMATION_INVOKE_PROMPT_PATH) {
    return readPayload("", undefined);
  }
  return {
    providerId: envString(e, "AUTOMATION_INVOKE_PROVIDER_ID", "claude"),
    harness: envString(e, "AUTOMATION_INVOKE_HARNESS"),
    credentialKind: envString(e, "AUTOMATION_INVOKE_CREDENTIAL_KIND"),
    credentialEnvVar: envString(e, "AUTOMATION_INVOKE_CREDENTIAL_ENV"),
    promptPath: envString(e, "AUTOMATION_INVOKE_PROMPT_PATH"),
    standingInstructionsPath: envString(e, "AUTOMATION_INVOKE_STANDING_INSTRUCTIONS_PATH"),
    standardsDir: envString(e, "AUTOMATION_INVOKE_STANDARDS_DIR"),
    jsonSchemaPath: envString(e, "AUTOMATION_INVOKE_SCHEMA_PATH"),
    workingDir: envString(e, "AUTOMATION_INVOKE_WORKING_DIR", ctx.workspaceDir),
    stage: envString(e, "AUTOMATION_INVOKE_STAGE", ctx.stage),
    role: envString(e, "AUTOMATION_INVOKE_ROLE"),
    secretName: envString(e, "AUTOMATION_INVOKE_SECRET_NAME"),
    allowedEffects: parseAllowedEffects(e.AUTOMATION_INVOKE_ALLOWED_EFFECTS),
    extraEnv: parseExtraEnv(e.AUTOMATION_INVOKE_EXTRA_ENV),
    model: envString(e, "AUTOMATION_INVOKE_MODEL"),
    modelLevel: envString(e, "AUTOMATION_INVOKE_MODEL_LEVEL"),
    effort: envString(e, "AUTOMATION_INVOKE_EFFORT"),
    permissionMode: envString(e, "AUTOMATION_INVOKE_PERMISSION_MODE", "dontAsk"),
    toolProfile: envString(e, "AUTOMATION_INVOKE_TOOL_PROFILE"),
    tools: parseInvokeTools(e.AUTOMATION_INVOKE_TOOLS),
    allowedTools: splitNonEmptyLines(e.AUTOMATION_INVOKE_ALLOWED_TOOLS),
    disallowedTools: splitNonEmptyLines(e.AUTOMATION_INVOKE_DISALLOWED_TOOLS),
    pluginDirs: parsePluginDirs(e.AUTOMATION_INVOKE_PLUGIN_DIRS),
    traceparent: envString(e, "AUTOMATION_INVOKE_TRACEPARENT"),
    ...readInvokeTimingAndSandbox(e),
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
  readonly transcriptJsonFile?: string | undefined;
  readonly otelFile?: string | undefined;
  readonly logFile?: string | undefined;
  readonly structuredOutputFile?: string | undefined;
  readonly runResultFile?: string | undefined;
  readonly harnessProblems?: number | undefined;
  readonly harnessProblemsJson?: string | undefined;
}

export function formatAdapterResult(fields: AdapterResultFields): CommandResult {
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
      "transcript-json-file": fields.transcriptJsonFile ?? "",
      "otel-file": fields.otelFile ?? "",
      "log-file": fields.logFile ?? "",
      "structured-output-file": fields.structuredOutputFile ?? "",
      "run-result-file": fields.runResultFile ?? "",
      "harness-problems": String(fields.harnessProblems ?? ""),
      "harness-problems-json": fields.harnessProblemsJson ?? "",
    },
    summaryMarkdown: "",
  });
}

export function resolveJudgeProvenance(params: {
  readonly stage: string;
  readonly harness: HarnessId;
  readonly model: string;
  readonly promptPath: string;
  readonly jsonSchemaPath?: string | undefined;
  readonly explicitCatalogSha?: unknown;
  readonly explicitRubricHash?: unknown;
}): JudgeProvenance | undefined {
  const hasExplicit =
    typeof params.explicitCatalogSha === "string" && typeof params.explicitRubricHash === "string";
  if (!isJudgedStageId(params.stage) && !hasExplicit) {
    return undefined;
  }
  const catalogSha =
    typeof params.explicitCatalogSha === "string" &&
    /^[0-9a-f]{40}$/iu.test(params.explicitCatalogSha)
      ? params.explicitCatalogSha.toLowerCase()
      : sha256Hex(JSON.stringify(MODELS_BY_HARNESS[params.harness] ?? {})).slice(0, 40);
  const promptText =
    params.promptPath && existsSync(params.promptPath)
      ? readFileSync(params.promptPath, "utf8")
      : "";
  const schemaText =
    params.jsonSchemaPath && existsSync(params.jsonSchemaPath)
      ? JSON.stringify(readOutputSchema(params.jsonSchemaPath))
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
