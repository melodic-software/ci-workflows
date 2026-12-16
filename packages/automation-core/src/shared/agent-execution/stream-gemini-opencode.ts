/**
 * Stream event handlers for Gemini CLI (`stream-json`), OpenCode CLI, and OpenAI HTTP completions.
 */

import {
  buildCanonicalEvent,
  toCanonicalTranscriptUsage,
} from "./canonical-transcript.ts";
import {
  extractResultCostUsd,
  extractResultDurationMs,
  mergeAgentUsage,
} from "./stream-metadata.ts";
import {
  asRecord,
  extractUsageFromRecord,
  type MutableParseState,
} from "./stream-state.ts";

/** Handles one parsed JSON event line from Gemini CLI. */
export function handleGeminiEvent(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const eventType = typeof obj.type === "string" ? obj.type : "";
  if (eventType === "init") {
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
  if (
    eventType === "message" &&
    obj.role === "assistant" &&
    typeof obj.content === "string"
  ) {
    if (obj.delta !== true) {
      state.turnsUsed += 1;
    }
    state.textChunks.push(obj.content);
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "turn.assistant",
        role: "assistant",
        turn: state.turnsUsed,
        text: obj.content,
      }),
    );
    return;
  }
  if (eventType === "tool_use" || eventType === "tool_result") {
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: eventType === "tool_use" ? "tool.call" : "tool.result",
        role: eventType === "tool_use" ? "assistant" : "tool",
        ...(typeof obj.tool_name === "string"
          ? { toolName: obj.tool_name }
          : {}),
        ...(typeof obj.tool_id === "string" ? { toolUseId: obj.tool_id } : {}),
      }),
    );
    return;
  }
  if (eventType === "result") {
    const stats = asRecord(obj.stats);
    state.usage = mergeAgentUsage(state.usage, extractUsageFromRecord(stats));
    state.durationMs =
      extractResultDurationMs(stats ?? obj) ?? state.durationMs;
    const error = asRecord(obj.error)?.message;
    if (typeof error === "string") {
      state.problems.push(error);
    }
    if (typeof obj.response === "string" && obj.response !== "") {
      state.textChunks.push(obj.response);
    }
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "session.result",
        usage: toCanonicalTranscriptUsage(state.usage),
        durationMs: state.durationMs,
      }),
    );
    return;
  }
  if (eventType === "error") {
    const msg = typeof obj.message === "string" ? obj.message : "Gemini error";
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

/** Handles one OpenAI-compatible HTTP chat completions JSON response. */
export function handleOpenAiHttpPayload(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  if (typeof obj.model === "string") {
    state.modelsUsed.add(obj.model);
  }
  state.usage = mergeAgentUsage(state.usage, extractUsageFromRecord(obj.usage));
  state.turnsUsed = Math.max(1, state.turnsUsed);
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = asRecord(choices[0]);
  const msg = asRecord(first?.message);
  const text = typeof msg?.content === "string" ? msg.content : "";
  if (text !== "") {
    state.textChunks.push(text);
  }
  if (first?.finish_reason === "length") {
    state.stopReasonHint = "max-turns";
  }
  state.events.push(
    buildCanonicalEvent({
      sequence: state.events.length,
      harness: state.harness,
      kind: "turn.assistant",
      role: "assistant",
      turn: 1,
      ...(typeof obj.model === "string" ? { model: obj.model } : {}),
      text,
    }),
  );
  state.events.push(
    buildCanonicalEvent({
      sequence: state.events.length,
      harness: state.harness,
      kind: "session.result",
      usage: toCanonicalTranscriptUsage(state.usage),
      stopReason: state.stopReasonHint ?? "completed",
    }),
  );
}

/** Handles one parsed JSON event line from OpenCode CLI. */
export function handleOpencodeEvent(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const part = asRecord(obj.part);
  const eventType = typeof obj.type === "string" ? obj.type : "";
  if (eventType === "text" && typeof part?.text === "string") {
    state.turnsUsed = Math.max(1, state.turnsUsed);
    state.textChunks.push(part.text);
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "turn.assistant",
        role: "assistant",
        text: part.text,
      }),
    );
    return;
  }
  if (eventType === "step_finish") {
    state.usage = mergeAgentUsage(
      state.usage,
      extractUsageFromRecord(part?.tokens ?? obj.tokens),
    );
    state.costUsd = extractResultCostUsd(part ?? obj) ?? state.costUsd;
    state.events.push(
      buildCanonicalEvent({
        sequence: state.events.length,
        harness: state.harness,
        kind: "session.result",
        usage: toCanonicalTranscriptUsage(state.usage),
        costUsd: state.costUsd,
      }),
    );
    return;
  }
  if (Array.isArray(obj.choices)) {
    handleOpenAiHttpPayload(state, obj);
  }
}
