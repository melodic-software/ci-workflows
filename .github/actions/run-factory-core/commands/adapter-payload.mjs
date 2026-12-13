/**
 * Payload parsing and output formatting helpers for `run-factory-core` adapter subcommands.
 */

import process from "node:process";

import { readPayload } from "./shared.mjs";

export const DEFAULT_MAX_TURNS = 25;
const DEFAULT_TIMEOUT_MINUTES = 30;
const MS_PER_MINUTE = 60_000;

/** @param {string | undefined} text @returns {string[]} */
function splitNonEmptyLines(text) {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** @param {unknown} raw @returns {readonly string[] | undefined} */
export function parseCommandArray(raw) {
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = JSON.parse(raw);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((p) => typeof p !== "string" || p.trim() === "")
    ) {
      throw new Error(
        "adapter-command must be a JSON array of non-empty strings",
      );
    }
    return parsed;
  }
  if (Array.isArray(raw) && raw.length > 0) {
    const filtered = raw.filter(
      (p) => typeof p === "string" && p.trim() !== "",
    );
    return filtered.length > 0 ? filtered : undefined;
  }
  return undefined;
}

/**
 * Read invocation payload from `payloadFile` / inline `payload`, or fall back to
 * `FACTORY_INVOKE_*` env variables (avoiding inline `node -e` payload staging in workflows).
 * @param {Record<string, any>} ctx
 * @returns {Record<string, any>}
 */
export function readInvokePayload(ctx) {
  if (ctx.payload !== undefined || (ctx.payloadFile ?? "") !== "") {
    return readPayload(ctx.payloadFile ?? "", ctx.payload);
  }
  const e = process.env;
  if (!e.FACTORY_INVOKE_PROVIDER_ID && !e.FACTORY_INVOKE_PROMPT_PATH) {
    return readPayload("", undefined);
  }
  const maxTurns = Number.parseInt(
    e.FACTORY_INVOKE_MAX_TURNS || String(DEFAULT_MAX_TURNS),
    10,
  );
  const timeoutMin = Number.parseInt(
    e.FACTORY_INVOKE_TIMEOUT_MINUTES || String(DEFAULT_TIMEOUT_MINUTES),
    10,
  );
  const fallbackReadyRaw = (e.FACTORY_INVOKE_FALLBACK_READY || "").trim();
  return {
    providerId: e.FACTORY_INVOKE_PROVIDER_ID || "claude",
    command: parseCommandArray(e.FACTORY_INVOKE_ADAPTER_COMMAND),
    credentialKind: e.FACTORY_INVOKE_CREDENTIAL_KIND || "",
    credentialEnvVar: e.FACTORY_INVOKE_CREDENTIAL_ENV || "",
    promptPath: e.FACTORY_INVOKE_PROMPT_PATH || "",
    jsonSchemaPath: e.FACTORY_INVOKE_SCHEMA_PATH || "",
    workingDir: e.FACTORY_INVOKE_WORKING_DIR || ctx.workspaceDir,
    lane: e.FACTORY_INVOKE_LANE || ctx.stage || "",
    role: e.FACTORY_INVOKE_ROLE || "",
    model: e.FACTORY_INVOKE_MODEL || "",
    effort: e.FACTORY_INVOKE_EFFORT || "",
    maxTurns:
      Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : DEFAULT_MAX_TURNS,
    timeoutMs:
      Number.isFinite(timeoutMin) && timeoutMin >= 1
        ? timeoutMin * MS_PER_MINUTE
        : DEFAULT_TIMEOUT_MINUTES * MS_PER_MINUTE,
    permissionMode: e.FACTORY_INVOKE_PERMISSION_MODE || "dontAsk",
    tools: splitNonEmptyLines(e.FACTORY_INVOKE_TOOLS),
    allowedTools: splitNonEmptyLines(
      e.FACTORY_INVOKE_ALLOWED_TOOLS || e.FACTORY_INVOKE_TOOLS,
    ),
    disallowedTools: splitNonEmptyLines(e.FACTORY_INVOKE_DISALLOWED_TOOLS),
    trustedPromptsOnly: e.FACTORY_INVOKE_TRUSTED_PROMPTS_ONLY === "true",
    traceparent: e.FACTORY_INVOKE_TRACEPARENT || "",
    otelReceiver: e.FACTORY_INVOKE_OTEL_RECEIVER === "true",
    fallbackReady:
      fallbackReadyRaw === "next-leg" ||
      fallbackReadyRaw === "true" ||
      fallbackReadyRaw === "handoff-only",
  };
}

/** @param {Record<string, any>} fields */
export function formatAdapterResult(fields) {
  return {
    outputs: {
      "result-json": JSON.stringify(fields.resultJson),
      outcome: fields.outcome,
      "lane-class": fields.laneClass ?? "",
      handoff: String(Boolean(fields.handoff)),
      "handoff-reason": fields.handoffReason ?? "",
      "lane-resets": fields.laneResets ?? "",
      "lane-turns": String(fields.laneTurns ?? 0),
      "lane-models": fields.laneModels ?? "",
      credential: fields.credential ?? "",
      "execution-file": fields.executionFile ?? "",
      "execution-file-clean": String(Boolean(fields.executionFileClean)),
      "otel-file": fields.otelFile ?? "",
      "log-file": fields.logFile ?? "",
      "structured-output-file": fields.structuredOutputFile ?? "",
    },
    summaryMarkdown: "",
  };
}
