/**
 * Stream event handlers for Claude Code (`stream-json`) and Codex CLI (`codex exec --json`).
 */

import {
  buildCanonicalEvent,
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
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "turn.assistant",
        role: "assistant",
        turn: state.turnsUsed,
        ...(model !== undefined ? { model } : {}),
        text: block.text,
      }),
    );
    return;
  }
  if (blockType === "tool_use") {
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "tool.call",
        role: "assistant",
        turn: state.turnsUsed,
        ...(typeof block.name === "string" ? { toolName: block.name } : {}),
        ...(typeof block.id === "string" ? { toolUseId: block.id } : {}),
      }),
    );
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
  state.events.push(
    buildCanonicalEvent({
      sequence: state.events.length,
      harness: state.harness,
      kind: "session.result",
      usage: toCanonicalTranscriptUsage(usage),
      costUsd: state.costUsd,
      durationMs: state.durationMs,
      ...(typeof obj.result === "string" ? { text: obj.result } : {}),
      ...(obj.is_error ? { isError: true } : {}),
      ...(state.stopReasonHint !== undefined
        ? { stopReason: state.stopReasonHint }
        : {}),
    }),
  );
}

/** Handles one parsed JSON event line from Claude Code CLI. */
export function handleClaudeEvent(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const eventType = typeof obj.type === "string" ? obj.type : "";
  if (eventType === "system") {
    const model = typeof obj.model === "string" ? obj.model : undefined;
    if (model !== undefined) {
      state.modelsUsed.add(model);
    }
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "session.start",
        role: "system",
        ...(model !== undefined ? { model } : {}),
      }),
    );
    return;
  }
  if (eventType === "assistant") {
    recordDocumentCalls(state, obj);
    recordMainResponse(state, obj);
    state.turnsUsed += 1;
    const msg = asRecord(obj.message);
    const model = typeof msg?.model === "string" ? msg.model : undefined;
    if (model !== undefined) {
      state.modelsUsed.add(model);
    }
    const content = Array.isArray(msg?.content) ? msg.content : [];
    for (const entry of content) {
      const block = asRecord(entry);
      if (block !== null) {
        recordClaudeAssistantBlock(state, block, model);
      }
    }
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

/** Handles one parsed JSON event line from Codex CLI (`codex exec --json`). */
export function handleCodexEvent(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const eventType = typeof obj.type === "string" ? obj.type : "";
  if (eventType === "thread.started") {
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "session.start",
        role: "system",
      }),
    );
    return;
  }
  if (eventType === "turn.started") {
    state.turnsUsed += 1;
    return;
  }
  if (eventType === "item.completed") {
    const item = asRecord(obj.item);
    if (item === null) {
      return;
    }
    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "agent_message" && typeof item.text === "string") {
      state.textChunks.push(item.text);
      state.events.push(
        buildCanonicalEvent({
          sequence: state.events.length,
          harness: state.harness,
          kind: "turn.assistant",
          role: "assistant",
          turn: state.turnsUsed,
          text: item.text,
        }),
      );
      return;
    }
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "tool.result",
        role: "tool",
        toolName: itemType,
        ...(typeof item.output === "string" ? { text: item.output } : {}),
      }),
    );
    return;
  }
  if (eventType === "turn.completed") {
    state.usage = mergeAgentUsage(
      state.usage,
      extractUsageFromRecord(obj.usage),
    );
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "session.result",
        usage: toCanonicalTranscriptUsage(state.usage),
      }),
    );
    return;
  }
  if (eventType === "error" || eventType === "turn.failed") {
    const message = obj.message ?? asRecord(obj.error)?.message;
    const msg = typeof message === "string" ? message : "Codex execution error";
    state.problems.push(msg);
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "error",
        isError: true,
        error: { message: msg },
      }),
    );
  }
}
