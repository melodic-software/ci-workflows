/**
 * NDJSON agent stream parser:
 * - Stream-level `error` event detection (classifying auth, credit-stop, rate-limit, other).
 * - Main-thread-only `context_window` parsing (ignores subagent messages where
 *   `parent_tool_use_id` is non-null so nested subagent turns never skew utilization).
 */

import {
  extractCostAndDuration,
  extractModelsUsed,
  extractRateLimitWindows,
  extractResetTimestamp,
  extractResultUsage,
  extractStopReason,
  parseJsonStructuredCandidate,
} from "./stream-metadata.ts";

/** @typedef {import("../../shared/types.js").AgentUsage} AgentUsage */
/** @typedef {import("../../shared/types.js").FailureClass} FailureClass */

/**
 * Classify a stream error message into a closed FailureClass.
 * @param {string} message
 * @param {number | undefined} [status]
 * @returns {{ readonly code: FailureClass; readonly retryable: boolean; readonly handoffReason?: "credit-stop" | "limit-stop" | "auth" }}
 */
export function classifyStreamError(message, status) {
  const lower = message.toLowerCase();
  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    lower.includes("authentication_error") ||
    lower.includes("invalid x-api-key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("api_key_invalid")
  ) {
    const handoff = status === 401 || status === 402 ? "auth" : undefined;
    return Object.freeze(
      handoff
        ? { code: "auth", retryable: false, handoffReason: handoff }
        : { code: "auth", retryable: false },
    );
  }
  if (
    lower.includes("credit balance is too low") ||
    lower.includes("insufficient credits") ||
    lower.includes("insufficient_quota") ||
    lower.includes("credit_stop")
  ) {
    return Object.freeze({
      code: "credit-stop",
      retryable: false,
      handoffReason: "credit-stop",
    });
  }
  if (
    status === 429 ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("resource_exhausted")
  ) {
    return Object.freeze({
      code: "rate-limit",
      retryable: true,
      handoffReason: "limit-stop",
    });
  }
  if (lower.includes("max_turns") || lower.includes("max turns")) {
    return Object.freeze({ code: "max-turns", retryable: false });
  }
  return Object.freeze({ code: "other", retryable: false });
}

/**
 * Parse NDJSON lines or single-JSON output from streaming agent CLIs
 * (`claude`, `codex exec --json`, `gemini --output-format stream-json`, or `custom-command`).
 * Tracks main-thread usage/context_window exclusively and detects stream-level errors.
 * @param {string} ndjsonText
 */
export function parseAgentStream(ndjsonText) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  /** @type {number | null} */
  let contextWindowTokens = null;
  let turnsUsed = 0;
  const seenMessageIds = new Set();
  /** @type {Record<string, unknown>[]} */
  const messages = [];
  /** @type {{ readonly message: string; readonly status?: number; readonly code: FailureClass; readonly retryable: boolean; readonly handoffReason?: "credit-stop" | "limit-stop" | "auth" } | null} */
  let streamError = null;
  /** @type {unknown} */
  let structuredOutput;
  let sawTypedEvent = false;
  let geminiAssistantChunks = "";
  let geminiDeltaActive = false;
  let sawGeminiDelta = false;

  for (const rawLine of ndjsonText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "") continue;
    /** @type {unknown} */
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
      continue;
    }
    const rec = /** @type {Record<string, unknown>} */ (event);
    messages.push(rec);
    if (typeof rec.type === "string") {
      sawTypedEvent = true;
    }
    const isSubagent =
      rec.parent_tool_use_id !== undefined && rec.parent_tool_use_id !== null;

    if (
      rec.type === "error" ||
      rec.type === "turn.failed" ||
      rec.is_error === true ||
      rec.subtype === "error_max_turns" ||
      (rec.type === "result" && rec.status === "error")
    ) {
      const errObj =
        rec.error && typeof rec.error === "object"
          ? /** @type {Record<string, unknown>} */ (rec.error)
          : undefined;
      const errorList = Array.isArray(rec.errors)
        ? rec.errors.filter((entry) => typeof entry === "string").join("; ")
        : "";
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof rec.result === "string"
            ? rec.result
            : typeof rec.message === "string"
              ? rec.message
              : rec.subtype === "error_max_turns"
                ? "error_max_turns"
                : errorList !== ""
                  ? errorList
                  : typeof rec.subtype === "string" && rec.subtype !== "success"
                    ? rec.subtype
                    : "agent stream reported an error";
      const status =
        typeof rec.api_error_status === "number"
          ? rec.api_error_status
          : typeof errObj?.status === "number"
            ? errObj.status
            : typeof errObj?.code === "number"
              ? errObj.code
              : typeof rec.status === "number"
                ? rec.status
                : undefined;
      const classified =
        rec.subtype === "error_max_turns"
          ? Object.freeze({
              code: /** @type {FailureClass} */ ("max-turns"),
              retryable: false,
            })
          : classifyStreamError(msg, status);
      if (typeof rec.num_turns === "number") {
        turnsUsed = rec.num_turns;
      }
      streamError = Object.freeze(
        status === undefined
          ? { message: msg, ...classified }
          : { message: msg, status, ...classified },
      );
      continue;
    }

    if (isSubagent) {
      continue;
    }

    if (rec.structured_output !== undefined) {
      structuredOutput = rec.structured_output;
    }

    if (rec.type === "assistant") {
      const msg =
        rec.message && typeof rec.message === "object"
          ? /** @type {Record<string, unknown>} */ (rec.message)
          : undefined;
      // https://code.claude.com/docs/en/agent-sdk/cost-tracking
      const repeated =
        typeof msg?.id === "string" && seenMessageIds.has(msg.id);
      if (typeof msg?.id === "string") seenMessageIds.add(msg.id);
      if (!repeated) turnsUsed += 1;
      const usage =
        !repeated && msg?.usage && typeof msg.usage === "object"
          ? /** @type {Record<string, unknown>} */ (msg.usage)
          : undefined;
      if (usage) {
        const inp =
          typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const out =
          typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
        const cacheRead =
          typeof usage.cache_read_input_tokens === "number"
            ? usage.cache_read_input_tokens
            : 0;
        const cacheCreate =
          typeof usage.cache_creation_input_tokens === "number"
            ? usage.cache_creation_input_tokens
            : 0;
        inputTokens += inp;
        outputTokens += out;
        cacheReadTokens += cacheRead;
        cacheCreationTokens += cacheCreate;
        contextWindowTokens = inp + cacheRead + cacheCreate;
      }
      if (typeof rec.context_window === "number") {
        contextWindowTokens = rec.context_window;
      }
    } else if (rec.type === "result") {
      if (typeof rec.num_turns === "number") {
        turnsUsed = rec.num_turns;
      }
      const stats =
        rec.stats && typeof rec.stats === "object"
          ? /** @type {Record<string, unknown>} */ (rec.stats)
          : undefined;
      if (stats) {
        if (typeof stats.input_tokens === "number") {
          inputTokens += stats.input_tokens;
        }
        if (typeof stats.output_tokens === "number") {
          outputTokens += stats.output_tokens;
        }
        if (typeof stats.cached === "number") {
          cacheReadTokens += stats.cached;
        }
      }
      if (typeof rec.response === "string" && structuredOutput === undefined) {
        const candidate = parseJsonStructuredCandidate(rec.response);
        if (candidate !== undefined) {
          structuredOutput = candidate;
        }
      }
    } else if (rec.type === "turn.completed") {
      turnsUsed += 1;
      const usage =
        rec.usage && typeof rec.usage === "object"
          ? /** @type {Record<string, unknown>} */ (rec.usage)
          : undefined;
      if (usage) {
        const inp =
          typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const out =
          typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
        const cached =
          typeof usage.cached_input_tokens === "number"
            ? usage.cached_input_tokens
            : 0;
        inputTokens += inp;
        outputTokens += out;
        cacheReadTokens += cached;
      }
    } else if (rec.type === "item.completed") {
      const item =
        rec.item && typeof rec.item === "object"
          ? /** @type {Record<string, unknown>} */ (rec.item)
          : undefined;
      if (
        item &&
        (item.type === "agent_message" || item.type === "message") &&
        typeof item.text === "string"
      ) {
        const candidate = parseJsonStructuredCandidate(item.text);
        if (candidate !== undefined) {
          structuredOutput = candidate;
        }
      }
    } else if (rec.type === "response.completed") {
      turnsUsed += 1;
      const resp =
        rec.response && typeof rec.response === "object"
          ? /** @type {Record<string, unknown>} */ (rec.response)
          : undefined;
      const usage =
        resp?.usage && typeof resp.usage === "object"
          ? /** @type {Record<string, unknown>} */ (resp.usage)
          : undefined;
      if (usage) {
        if (typeof usage.input_tokens === "number") {
          inputTokens += usage.input_tokens;
        }
        if (typeof usage.output_tokens === "number") {
          outputTokens += usage.output_tokens;
        }
      }
      if (typeof resp?.output_text === "string") {
        const candidate = parseJsonStructuredCandidate(resp.output_text);
        if (candidate !== undefined) {
          structuredOutput = candidate;
        }
      }
    } else if (rec.type === "message" && rec.role === "assistant") {
      if (rec.delta === true) {
        if (!geminiDeltaActive) {
          geminiAssistantChunks = "";
          geminiDeltaActive = true;
          turnsUsed += 1;
        }
        sawGeminiDelta = true;
      } else {
        geminiDeltaActive = false;
        geminiAssistantChunks = "";
        turnsUsed += 1;
      }
      if (typeof rec.content === "string") {
        geminiAssistantChunks =
          rec.delta === true
            ? geminiAssistantChunks + rec.content
            : rec.content;
      }
    } else if (
      (rec.type === "message" && rec.role !== "assistant") ||
      rec.type === "tool_use" ||
      rec.type === "tool_result"
    ) {
      geminiDeltaActive = false;
      geminiAssistantChunks = "";
    } else if (rec.type === undefined && typeof rec.response === "string") {
      const candidate = parseJsonStructuredCandidate(rec.response);
      if (candidate !== undefined) {
        structuredOutput = candidate;
      }
    }
  }

  if (sawGeminiDelta && turnsUsed === 0) {
    turnsUsed = 1;
  }
  if (structuredOutput === undefined && geminiAssistantChunks !== "") {
    const candidate = parseJsonStructuredCandidate(geminiAssistantChunks);
    if (candidate !== undefined) {
      structuredOutput = candidate;
    }
  }
  if (structuredOutput === undefined && !sawTypedEvent && !streamError) {
    const candidate = parseJsonStructuredCandidate(ndjsonText);
    if (candidate !== undefined) {
      structuredOutput = candidate;
    }
  }

  const totals = extractResultUsage(messages);
  /** @type {AgentUsage} */
  const usage = Object.freeze({
    inputTokens: totals?.inputTokens ?? inputTokens,
    outputTokens: totals?.outputTokens ?? outputTokens,
    cacheReadTokens: totals?.cacheReadTokens ?? cacheReadTokens,
    contextWindowTokens,
  });

  const rateLimitWindows = extractRateLimitWindows(messages);
  const resetsAt = extractResetTimestamp(messages, streamError?.message);
  const modelsUsed = extractModelsUsed(messages);
  const { durationMs, costUsd } = extractCostAndDuration(messages);
  const stopReason = extractStopReason(messages);

  return Object.freeze({
    usage,
    cacheCreationTokens: totals?.cacheCreationTokens ?? cacheCreationTokens,
    turnsUsed,
    streamError,
    structuredOutput,
    messages: Object.freeze(messages),
    modelsUsed,
    rateLimitWindows,
    resetsAt,
    durationMs,
    costUsd,
    stopReason,
  });
}
