/**
 * Stream metadata extractors and structured leg-log builder for `AgentAdapter` parity:
 * - Rate-limit window & reset timestamp extraction (`lane-resets`)
 * - Model usage extraction (`lane-models`)
 * - Credential-scanned JSONL leg log (`log-file`) compatible with `report-lane-outcome`.
 */

import type { AgentProviderId, AgentUsage } from "../../shared/types.ts";

export interface RateLimitWindowInfo {
  readonly utilization: number | null;
  readonly resetsAt: string | null;
  readonly status: string;
}

/**
 * Attempt to parse a structured JSON object/array from raw text or a fenced JSON code block.
 */
export function parseJsonStructuredCandidate(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const tryParse = (raw: string): unknown => {
    try {
      const value: unknown = JSON.parse(raw);
      if (value !== null && typeof value === "object") {
        return value;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;
  let lastParsed: unknown;
  for (const match of trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/gu)) {
    if (typeof match[1] === "string") {
      const candidate = tryParse(match[1].trim());
      if (candidate !== undefined) {
        lastParsed = candidate;
      }
    }
  }
  return lastParsed;
}

const REGAIN_ACCESS_PATTERN =
  /regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}):(\d{2}) UTC/u;

const NON_NEGATIVE_INT = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;

const NON_NEGATIVE_NUM = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;

function toIsoSeconds(date: Date): string | null {
  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString().replace(/\.000Z$/u, "Z");
}

function normalizeResetEpochOrIso(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return toIsoSeconds(new Date(ms));
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const trimmed = raw.trim();
    if (/^\d+$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return toIsoSeconds(
          new Date(numeric > 1e12 ? numeric : numeric * 1000),
        );
      }
    }
    return toIsoSeconds(new Date(trimmed));
  }
  return null;
}

/**
 * Extract subscription rate-limit windows from parsed stream messages (`rate_limit_event`).
 */
export function extractRateLimitWindows(
  messages: readonly Record<string, unknown>[],
): Readonly<Record<string, RateLimitWindowInfo>> {
  const windows: Record<string, RateLimitWindowInfo> = {};
  for (const msg of messages) {
    if (msg.type !== "rate_limit_event") continue;
    const info =
      msg.rate_limit_info !== null &&
      typeof msg.rate_limit_info === "object" &&
      !Array.isArray(msg.rate_limit_info)
        ? (msg.rate_limit_info as Record<string, unknown>)
        : null;
    if (info === null) continue;
    const key =
      typeof info.rateLimitType === "string" && info.rateLimitType.trim() !== ""
        ? info.rateLimitType.trim()
        : typeof info.window === "string" && info.window.trim() !== ""
          ? info.window.trim()
          : "default";
    const util = NON_NEGATIVE_NUM(info.utilization);
    const resetsAt = normalizeResetEpochOrIso(info.resetsAt ?? info.resets_at);
    const status =
      typeof info.status === "string" && info.status.trim() !== ""
        ? info.status.trim()
        : "unknown";
    const prev = windows[key];
    const maxUtil =
      prev?.utilization !== null && prev?.utilization !== undefined
        ? util !== null
          ? Math.max(prev.utilization, util)
          : prev.utilization
        : util;
    windows[key] = Object.freeze({
      utilization: maxUtil,
      resetsAt: resetsAt ?? prev?.resetsAt ?? null,
      status,
    });
  }
  return Object.freeze(windows);
}

/**
 * Extract the blocking ISO 8601 UTC reset timestamp from rejected `rate_limit_event`
 * messages or credit-stop `regain access on YYYY-MM-DD at HH:MM UTC` messages.
 */
export function extractResetTimestamp(
  messages: readonly Record<string, unknown>[],
  errorMessage?: string,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.type !== "rate_limit_event") continue;
    const info =
      msg.rate_limit_info !== null &&
      typeof msg.rate_limit_info === "object" &&
      !Array.isArray(msg.rate_limit_info)
        ? (msg.rate_limit_info as Record<string, unknown>)
        : null;
    if (info?.status === "rejected") {
      const iso = normalizeResetEpochOrIso(info.resetsAt ?? info.resets_at);
      if (iso !== null) return iso;
    }
  }

  const candidateTexts: string[] = [];
  if (typeof errorMessage === "string" && errorMessage !== "") {
    candidateTexts.push(errorMessage);
  }
  for (const msg of messages) {
    if (typeof msg.result === "string") candidateTexts.push(msg.result);
    if (typeof msg.message === "string") candidateTexts.push(msg.message);
  }
  for (const text of candidateTexts) {
    const match = REGAIN_ACCESS_PATTERN.exec(text);
    if (match) {
      const iso = toIsoSeconds(
        new Date(`${match[1]}T${match[2]}:${match[3]}:00Z`),
      );
      if (iso !== null) return iso;
    }
  }
  return null;
}

/**
 * Extract unique model identifiers reported in `result.modelUsage` or `assistant.message.model`.
 */
export function extractModelsUsed(
  messages: readonly Record<string, unknown>[],
): readonly string[] {
  const models = new Set<string>();
  for (const msg of messages) {
    if (
      msg.type === "result" &&
      msg.modelUsage !== null &&
      typeof msg.modelUsage === "object" &&
      !Array.isArray(msg.modelUsage)
    ) {
      for (const name of Object.keys(
        msg.modelUsage as Record<string, unknown>,
      )) {
        const trimmed = name.trim();
        if (trimmed !== "") models.add(trimmed);
      }
    }
    if (msg.type === "assistant") {
      const inner =
        msg.message !== null &&
        typeof msg.message === "object" &&
        !Array.isArray(msg.message)
          ? (msg.message as Record<string, unknown>)
          : null;
      if (typeof inner?.model === "string" && inner.model.trim() !== "") {
        models.add(inner.model.trim());
      }
    }
  }
  return Object.freeze([...models].sort());
}

/**
 * Extract `duration_ms` and `total_cost_usd` from the final `result` message if present.
 */
export function extractCostAndDuration(
  messages: readonly Record<string, unknown>[],
): { readonly durationMs: number | null; readonly costUsd: number | null } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.type !== "result") continue;
    return Object.freeze({
      durationMs: NON_NEGATIVE_INT(msg.duration_ms),
      costUsd: NON_NEGATIVE_NUM(msg.total_cost_usd),
    });
  }
  return Object.freeze({ durationMs: null, costUsd: null });
}

/**
 * Read run token totals from the last `result` message that reports any.
 * Per-message output counts are placeholders and repeat for each block of one message:
 * https://code.claude.com/docs/en/agent-sdk/cost-tracking
 */
export function extractResultUsage(
  messages: readonly Record<string, unknown>[],
): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
} | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (
      msg?.type !== "result" ||
      msg.usage === null ||
      typeof msg.usage !== "object"
    ) {
      continue;
    }
    const usage = msg.usage as Record<string, unknown>;
    const inputTokens = NON_NEGATIVE_INT(usage.input_tokens) ?? 0;
    const outputTokens = NON_NEGATIVE_INT(usage.output_tokens) ?? 0;
    const cacheReadTokens =
      NON_NEGATIVE_INT(usage.cache_read_input_tokens) ?? 0;
    const cacheCreationTokens =
      NON_NEGATIVE_INT(usage.cache_creation_input_tokens) ?? 0;
    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens ===
      0
    ) {
      continue;
    }
    return Object.freeze({
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
    });
  }
  return null;
}

const STOP_REASON_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/iu;

/**
 * Extract closed `stop_reason` token from the final `result` or last `assistant` message.
 */
export function extractStopReason(
  messages: readonly Record<string, unknown>[],
): string | null {
  let resultMsg: Record<string, unknown> | undefined;
  let assistantMsg: Record<string, unknown> | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!resultMsg && msg?.type === "result") resultMsg = msg;
    if (!assistantMsg && msg?.type === "assistant") assistantMsg = msg;
    if (resultMsg && assistantMsg) break;
  }
  const inner =
    assistantMsg?.message &&
    typeof assistantMsg.message === "object" &&
    !Array.isArray(assistantMsg.message)
      ? (assistantMsg.message as Record<string, unknown>)
      : null;
  const subtype =
    typeof resultMsg?.subtype === "string" && resultMsg.subtype !== "success"
      ? resultMsg.subtype
      : null;
  for (const candidate of [
    resultMsg?.stop_reason,
    inner?.stop_reason,
    subtype,
  ]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (STOP_REASON_PATTERN.test(trimmed)) return trimmed;
    }
  }
  return null;
}

/**
 * Build a structured JSONL leg log record compatible with `report-lane-outcome`'s `log-file`.
 */
export function buildAdapterLegLogRecord(params: {
  readonly runId: string;
  readonly lane: string;
  readonly role: string;
  readonly providerId: AgentProviderId;
  readonly secretName: string;
  readonly model: string;
  readonly modelsUsed: readonly string[];
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number | null;
  readonly exitCode: number | null;
  readonly turnsUsed: number;
  readonly failureClass: string;
  readonly resetsAt: string | null;
  readonly costUsd: number | null;
  readonly usage: AgentUsage;
  readonly cacheCreationTokens: number;
  readonly rateLimitWindows: Readonly<Record<string, RateLimitWindowInfo>>;
}): Record<string, unknown> {
  return Object.freeze({
    run_id: params.runId,
    lane: params.lane,
    role: params.role,
    leg: 1,
    provider: params.providerId,
    secret: params.secretName,
    model: params.model,
    models_used: Object.fromEntries(
      params.modelsUsed.map((name) => [name, {}]),
    ),
    started_at: params.startedAt,
    ended_at: params.endedAt,
    duration_ms: params.durationMs,
    exit_code: params.exitCode,
    total_cost_usd: params.costUsd,
    num_turns: params.turnsUsed,
    class: params.failureClass,
    resets: params.resetsAt,
    usage: {
      input_tokens: params.usage.inputTokens,
      output_tokens: params.usage.outputTokens,
      cache_read_input_tokens: params.usage.cacheReadTokens,
      cache_creation_input_tokens: params.cacheCreationTokens,
    },
    rate_limits: Object.fromEntries(
      Object.entries(params.rateLimitWindows).map(([window, info]) => [
        window,
        {
          utilization: info.utilization,
          resets_at: info.resetsAt,
          status: info.status,
        },
      ]),
    ),
  });
}
