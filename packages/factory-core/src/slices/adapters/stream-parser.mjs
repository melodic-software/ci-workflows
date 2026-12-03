/**
 * NDJSON agent stream parser:
 * - Stream-level `error` event detection (classifying auth, credit-stop, rate-limit, other).
 * - Main-thread-only `context_window` parsing (ignores subagent messages where
 *   `parent_tool_use_id` is non-null so nested subagent turns never skew utilization).
 */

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
    lower.includes("invalid x-api-key")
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
    lower.includes("rate limit")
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
 * Parse NDJSON lines from a streaming agent CLI (e.g. `claude --output-format stream-json`).
 * Tracks main-thread usage/context_window exclusively and detects stream-level errors.
 * @param {string} ndjsonText
 */
export function parseAgentStream(ndjsonText) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  /** @type {number | null} */
  let contextWindowTokens = null;
  let turnsUsed = 0;
  /** @type {{ readonly message: string; readonly status?: number; readonly code: FailureClass; readonly retryable: boolean; readonly handoffReason?: "credit-stop" | "limit-stop" | "auth" } | null} */
  let streamError = null;
  /** @type {unknown} */
  let structuredOutput;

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
    const isSubagent =
      rec.parent_tool_use_id !== undefined && rec.parent_tool_use_id !== null;

    if (
      rec.type === "error" ||
      rec.is_error === true ||
      rec.subtype === "error_max_turns"
    ) {
      const errObj =
        rec.error && typeof rec.error === "object"
          ? /** @type {Record<string, unknown>} */ (rec.error)
          : undefined;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof rec.result === "string"
            ? rec.result
            : typeof rec.message === "string"
              ? rec.message
              : rec.subtype === "error_max_turns"
                ? "error_max_turns"
                : "agent stream reported an error";
      const status =
        typeof rec.api_error_status === "number"
          ? rec.api_error_status
          : typeof errObj?.status === "number"
            ? errObj.status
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

    if (rec.type === "assistant") {
      turnsUsed += 1;
      const msg =
        rec.message && typeof rec.message === "object"
          ? /** @type {Record<string, unknown>} */ (rec.message)
          : undefined;
      const usage =
        msg?.usage && typeof msg.usage === "object"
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
        contextWindowTokens = inp + cacheRead + cacheCreate;
      }
      if (typeof rec.context_window === "number") {
        contextWindowTokens = rec.context_window;
      }
    } else if (rec.type === "result") {
      if (typeof rec.num_turns === "number") {
        turnsUsed = rec.num_turns;
      }
      if (rec.structured_output !== undefined) {
        structuredOutput = rec.structured_output;
      }
    }
  }

  /** @type {AgentUsage} */
  const usage = Object.freeze({
    inputTokens,
    outputTokens,
    cacheReadTokens,
    contextWindowTokens,
  });

  return Object.freeze({
    usage,
    turnsUsed,
    streamError,
    structuredOutput,
  });
}
