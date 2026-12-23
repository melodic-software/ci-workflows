/**
 * Stream event handlers for Claude Code (`stream-json`).
 */

import {
  buildRateLimitEvent,
  toCanonicalTranscriptUsage,
} from "./canonical-transcript.ts";
import {
  emptyAgentUsage,
  extractResultCostUsd,
  extractResultDurationMs,
  mergeAgentUsage,
} from "./stream-metadata.ts";
import {
  asRecord,
  extractUsageFromRecord,
  type MutableParseState,
  pushEvent,
} from "./stream-state.ts";

const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

function recordClaudeAssistantBlock(
  state: MutableParseState,
  block: Record<string, unknown>,
  model: string | undefined,
): void {
  const blockType = typeof block.type === "string" ? block.type : "";
  if (blockType === "text" && typeof block.text === "string") {
    state.textChunks.push(block.text);
    pushEvent(state, {
      kind: "turn.assistant",
      role: "assistant",
      turn: state.turnsUsed,
      ...(model !== undefined ? { model } : {}),
      text: block.text,
    });
    return;
  }
  if (blockType === "tool_use") {
    pushEvent(state, {
      kind: "tool.call",
      role: "assistant",
      turn: state.turnsUsed,
      ...(typeof block.name === "string" ? { toolName: block.name } : {}),
      ...(typeof block.id === "string" ? { toolUseId: block.id } : {}),
    });
  }
}

/**
 * `--max-turns` stops the main agent after that many model responses. Claude Code writes one event
 * per content block, so a response is its message id. The result's `num_turns` also counts every
 * tool result, so a run with parallel tool calls reports more turns than its cap and still succeeds.
 */
function recordMainResponse(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const msg = asRecord(obj.message);
  if (
    typeof obj.parent_tool_use_id !== "string" &&
    typeof msg?.id === "string" &&
    msg.model !== "<synthetic>"
  ) {
    state.mainMessageIds.add(msg.id);
    if (typeof msg.model === "string") {
      state.answeringModel = msg.model;
    }
  }
}

/** Tracks whether the last result for a document of the main agent was a refusal. */
function recordDocumentCalls(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  if (typeof obj.parent_tool_use_id === "string") return;
  const content = asRecord(obj.message)?.content;
  for (const entry of Array.isArray(content) ? content : []) {
    const block = asRecord(entry);
    if (block?.type === "tool_use" && block.name === STRUCTURED_OUTPUT_TOOL) {
      state.documentCallIds.add(block.id);
    } else if (
      block?.type === "tool_result" &&
      state.documentCallIds.has(block.tool_use_id)
    ) {
      state.documentRefused = Boolean(block.is_error);
    }
  }
}

function handleClaudeRateLimit(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const info = asRecord(obj.rate_limit_info) ?? obj;
  const rateEvent = buildRateLimitEvent({
    sequence: state.events.length,
    harness: state.harness,
    window:
      typeof info.rateLimitType === "string" ? info.rateLimitType : "default",
    status: typeof info.status === "string" ? info.status : "warning",
    utilization: typeof info.utilization === "number" ? info.utilization : null,
    rawResetsAt: info.resetsAt ?? info.resets_at,
  });
  state.events.push(rateEvent);
  const resetsAt = rateEvent.rateLimit?.resetsAt;
  if (resetsAt !== undefined && resetsAt !== null) {
    state.resetsAt = resetsAt;
  }
  state.limitRejected = info.status === "rejected" && !info.isUsingOverage;
}

function recordResultProblems(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  state.problems.length = 0;
  if (
    state.apiErrorStatus !== undefined &&
    typeof obj.result === "string" &&
    obj.result !== ""
  ) {
    state.problems.push(obj.result);
  }
  if (Array.isArray(obj.errors)) {
    for (const errText of obj.errors) {
      if (typeof errText === "string") {
        state.problems.push(errText);
      }
    }
  }
}

function handleClaudeResult(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const usage = mergeAgentUsage(
    emptyAgentUsage(),
    extractUsageFromRecord(obj.usage),
  );
  state.usage = usage;
  state.costUsd = extractResultCostUsd(obj) ?? state.costUsd;
  state.durationMs = extractResultDurationMs(obj) ?? state.durationMs;
  if (state.mainMessageIds.size > 0) {
    state.turnsUsed = state.mainMessageIds.size;
    state.mainMessageIds.clear();
  } else if (typeof obj.num_turns === "number" && obj.num_turns > 0) {
    state.turnsUsed = Math.trunc(obj.num_turns);
  }
  if (obj.structured_output !== undefined) {
    state.structuredOutput = obj.structured_output;
  }
  if (typeof obj.result === "string" && obj.result !== "") {
    state.textChunks.push(obj.result);
  }
  state.stopReasonHint =
    obj.subtype === "error_max_turns" ? "max-turns" : undefined;
  const endedByApiError = Boolean(obj.is_error) && obj.subtype === "success";
  state.limitRejected &&= endedByApiError;
  state.apiErrorStatus =
    obj.is_error && typeof obj.api_error_status === "number"
      ? obj.api_error_status
      : undefined;
  recordResultProblems(state, obj);
  pushEvent(state, {
    kind: "session.result",
    usage: toCanonicalTranscriptUsage(usage),
    costUsd: state.costUsd,
    durationMs: state.durationMs,
    ...(typeof obj.result === "string" ? { text: obj.result } : {}),
    ...(obj.is_error ? { isError: true } : {}),
    ...(state.stopReasonHint !== undefined
      ? { stopReason: state.stopReasonHint }
      : {}),
  });
}

function handleClaudeAssistant(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  recordDocumentCalls(state, obj);
  recordMainResponse(state, obj);
  state.turnsUsed += 1;
  const msg = asRecord(obj.message);
  const model = typeof msg?.model === "string" ? msg.model : undefined;
  if (model !== undefined && model !== "<synthetic>") {
    state.modelsUsed.add(model);
  }
  const content = Array.isArray(msg?.content) ? msg.content : [];
  for (const entry of content) {
    const block = asRecord(entry);
    if (block !== null) {
      recordClaudeAssistantBlock(state, block, model);
    }
  }
}

/** Handles one parsed JSON event line from Claude Code CLI. */
export function handleClaudeEvent(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const eventType = typeof obj.type === "string" ? obj.type : "";
  if (eventType === "system") {
    const model = typeof obj.model === "string" ? obj.model : undefined;
    pushEvent(state, {
      kind: "session.start",
      role: "system",
      ...(model !== undefined ? { model } : {}),
    });
    return;
  }
  if (eventType === "assistant") {
    handleClaudeAssistant(state, obj);
    return;
  }
  if (eventType === "user") {
    recordDocumentCalls(state, obj);
    return;
  }
  if (eventType === "rate_limit_event") {
    handleClaudeRateLimit(state, obj);
    return;
  }
  if (eventType === "result") {
    handleClaudeResult(state, obj);
  }
}
