import { mergeAgentUsage } from "../../stream-metadata.ts";
import { asRecord, type MutableParseState, pushEvent } from "../../stream-state.ts";

const pendingDeltaByState = new WeakMap<MutableParseState, string[]>();
const transientErrorsByState = new WeakMap<MutableParseState, string[]>();

const INVALID_KEY_PATTERN = /\b(?:api key not valid|api_key_invalid|invalid api key)\b/iu;
const BILLING_STOP_PATTERN =
  /\b(?:credit balance is too low|out of credits|billing hard limit|enforced_spend_limit_reached|spend limit)\b/iu;
const RATE_LIMIT_PATTERN =
  /\b(?:resource_exhausted|rate[_ ]limit|too many requests|429|exceeded your current quota)\b/iu;

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function asNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function flushGeminiAssistantDeltas(state: MutableParseState): void {
  const buffered = pendingDeltaByState.get(state);
  if (buffered === undefined || buffered.length === 0) {
    return;
  }
  const combined = buffered.join("").trim();
  pendingDeltaByState.set(state, []);
  if (combined !== "") {
    state.textChunks.push(combined);
    state.turnsUsed += 1;
    pushEvent(state, { kind: "turn.assistant", role: "assistant", text: combined });
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const entry of content) {
    const rec = asRecord(entry);
    if (rec !== null && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("");
}

function recordGeminiUsage(state: MutableParseState, rawStats: unknown): void {
  const stats = asRecord(rawStats);
  if (stats === null) {
    return;
  }
  const rawInput = asNonNegativeNumber(stats.input_tokens ?? stats.input);
  const cachedTokens = asNonNegativeNumber(stats.cached ?? stats.cached_tokens);
  const outputTokens = asNonNegativeNumber(stats.output_tokens ?? stats.output);
  const reasoningTokens = asNonNegativeNumber(stats.thoughts ?? stats.reasoning_tokens);
  const uncachedInput = Math.max(0, rawInput - cachedTokens);
  state.usage = mergeAgentUsage(state.usage, {
    inputTokens: uncachedInput,
    outputTokens,
    cacheReadTokens: cachedTokens,
    reasoningTokens,
  });
  const durationMs = stats.duration_ms;
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
    state.durationMs = Math.trunc(durationMs);
  }
  const models = asRecord(stats.models);
  if (models !== null) {
    for (const modelName of Object.keys(models)) {
      if (modelName.trim() !== "") {
        state.modelsUsed.add(modelName.trim());
      }
    }
  }
}

function clearRecoveredTransientErrors(state: MutableParseState): void {
  state.limitRejected = false;
  state.apiErrorStatus = undefined;
  const transient = transientErrorsByState.get(state);
  if (transient === undefined || transient.length === 0) {
    return;
  }
  for (const msg of transient) {
    const idx = state.problems.indexOf(msg);
    if (idx !== -1) {
      state.problems.splice(idx, 1);
    }
  }
  transientErrorsByState.set(state, []);
}

function normalizeGeminiError(
  rawMessage: string,
  rawStatus: unknown,
): {
  readonly message: string;
  readonly apiErrorStatus?: number | undefined;
  readonly limitRejected: boolean;
} {
  const numericStatus =
    typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 400
      ? rawStatus
      : undefined;
  if (INVALID_KEY_PATTERN.test(rawMessage)) {
    return {
      message: `401 unauthorized: invalid api key (${rawMessage})`,
      apiErrorStatus: 401,
      limitRejected: false,
    };
  }
  const isRateLimit = numericStatus === 429 || RATE_LIMIT_PATTERN.test(rawMessage);
  if (isRateLimit && !BILLING_STOP_PATTERN.test(rawMessage)) {
    return {
      message: "429 too many requests: Gemini rate limit / RESOURCE_EXHAUSTED",
      apiErrorStatus: 429,
      limitRejected: true,
    };
  }
  return {
    message: rawMessage,
    apiErrorStatus: numericStatus,
    limitRejected: false,
  };
}

function recordGeminiError(
  state: MutableParseState,
  obj: Record<string, unknown>,
  options: { readonly terminal: boolean },
): void {
  const errorRec = asRecord(obj.error);
  const rawMessage =
    asNonEmptyString(errorRec?.message) ??
    asNonEmptyString(obj.message) ??
    "gemini execution error";
  const normalized = normalizeGeminiError(
    rawMessage,
    errorRec?.status ?? errorRec?.code ?? obj.status ?? obj.code,
  );
  state.problems.push(normalized.message);
  if (!options.terminal) {
    const existing = transientErrorsByState.get(state) ?? [];
    existing.push(normalized.message);
    transientErrorsByState.set(state, existing);
  }
  if (normalized.apiErrorStatus !== undefined) {
    state.apiErrorStatus = normalized.apiErrorStatus;
  }
  if (normalized.limitRejected) {
    state.limitRejected = true;
  }
  pushEvent(state, { kind: "error", isError: true, text: normalized.message });
}

function handleGeminiMessage(state: MutableParseState, obj: Record<string, unknown>): void {
  const role = asNonEmptyString(obj.role);
  if (role !== "assistant") {
    return;
  }
  const text = extractMessageText(obj.content);
  if (text === "") {
    return;
  }
  if (typeof obj.delta === "boolean" && obj.delta) {
    const buffered = pendingDeltaByState.get(state) ?? [];
    buffered.push(text);
    pendingDeltaByState.set(state, buffered);
    return;
  }
  flushGeminiAssistantDeltas(state);
  const trimmed = text.trim();
  if (trimmed !== "") {
    state.textChunks.push(trimmed);
    state.turnsUsed += 1;
    pushEvent(state, { kind: "turn.assistant", role: "assistant", text: trimmed });
  }
}

function handleGeminiToolUse(state: MutableParseState, obj: Record<string, unknown>): void {
  flushGeminiAssistantDeltas(state);
  const toolName = asNonEmptyString(obj.tool_name) ?? asNonEmptyString(obj.name) ?? "tool";
  const toolUseId = asNonEmptyString(obj.tool_id) ?? asNonEmptyString(obj.id);
  pushEvent(state, {
    kind: "tool.call",
    role: "assistant",
    toolName,
    ...(toolUseId === undefined ? {} : { toolUseId }),
  });
}

function handleGeminiToolResult(state: MutableParseState, obj: Record<string, unknown>): void {
  const toolUseId = asNonEmptyString(obj.tool_id) ?? asNonEmptyString(obj.id);
  const output = asNonEmptyString(obj.output);
  const isError = asNonEmptyString(obj.status) === "error";
  pushEvent(state, {
    kind: "tool.result",
    role: "tool",
    ...(toolUseId === undefined ? {} : { toolUseId }),
    ...(output === undefined ? {} : { text: output }),
    ...(isError ? { isError: true } : {}),
  });
}

function handleGeminiResult(state: MutableParseState, obj: Record<string, unknown>): void {
  flushGeminiAssistantDeltas(state);
  recordGeminiUsage(state, obj.stats);
  const response = asNonEmptyString(obj.response) ?? asNonEmptyString(obj.text);
  if (response !== undefined && state.textChunks.at(-1) !== response) {
    state.textChunks.push(response);
  }
  if (state.turnsUsed === 0) {
    state.turnsUsed = 1;
  }
  const status = asNonEmptyString(obj.status);
  if (status === "error") {
    clearRecoveredTransientErrors(state);
    recordGeminiError(state, obj, { terminal: true });
  } else {
    clearRecoveredTransientErrors(state);
  }
  pushEvent(state, { kind: "session.result", turn: state.turnsUsed });
}

export function handleGeminiEvent(state: MutableParseState, obj: Record<string, unknown>): void {
  const model = asNonEmptyString(obj.model);
  if (model !== undefined) {
    state.modelsUsed.add(model);
  }
  const eventType = asNonEmptyString(obj.type);
  switch (eventType) {
    case "init":
      pushEvent(state, {
        kind: "session.start",
        role: "system",
        ...(model === undefined ? {} : { model }),
        text: "gemini.init",
      });
      return;
    case "message":
      handleGeminiMessage(state, obj);
      return;
    case "tool_use":
      handleGeminiToolUse(state, obj);
      return;
    case "tool_result":
      handleGeminiToolResult(state, obj);
      return;
    case "error":
      flushGeminiAssistantDeltas(state);
      recordGeminiError(state, obj, { terminal: false });
      return;
    case "result":
      handleGeminiResult(state, obj);
      return;
    default:
      pushEvent(state, { kind: "log", text: eventType ?? "gemini-event" });
  }
}
