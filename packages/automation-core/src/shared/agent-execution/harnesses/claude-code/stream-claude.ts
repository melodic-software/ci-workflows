import type { AgentUsage } from "#shared/kernel/index.ts";

import { buildRateLimitEvent, toCanonicalTranscriptUsage } from "../../canonical-transcript.ts";
import type { LiveLogEntry, LiveLogParsedLine } from "../../live-log.ts";
import {
  emptyAgentUsage,
  extractResultCostUsd,
  extractResultDurationMs,
  mergeAgentUsage,
} from "../../stream-metadata.ts";
import {
  asRecord,
  extractUsageFromRecord,
  type MutableParseState,
  parseJsonRecord,
  pushEvent,
} from "../../stream-state.ts";

const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

function messageBlocks(obj: Record<string, unknown>): readonly Record<string, unknown>[] {
  const content = asRecord(obj.message)?.content;
  return Array.isArray(content) ? content.map(asRecord).filter((block) => block !== null) : [];
}

const subagentParent = (obj: Record<string, unknown>): string | undefined =>
  typeof obj.parent_tool_use_id === "string" ? obj.parent_tool_use_id : undefined;

function recordClaudeAssistantBlock(
  state: MutableParseState,
  block: Record<string, unknown>,
  model: string | undefined,
  parentToolUseId: string | undefined,
): void {
  const parent = parentToolUseId === undefined ? {} : { parentToolUseId };
  if (block.type === "text" && typeof block.text === "string") {
    if (parentToolUseId === undefined) state.textChunks.push(block.text);
    pushEvent(state, {
      kind: "turn.assistant",
      role: "assistant",
      turn: state.turnsUsed,
      ...parent,
      ...(model === undefined ? {} : { model }),
      text: block.text,
    });
    return;
  }
  if (block.type === "tool_use") {
    pushEvent(state, {
      kind: "tool.call",
      role: "assistant",
      turn: state.turnsUsed,
      ...parent,
      ...(typeof block.name === "string" ? { toolName: block.name } : {}),
      ...(typeof block.id === "string" ? { toolUseId: block.id } : {}),
    });
  }
}

function recordMainResponse(state: MutableParseState, obj: Record<string, unknown>): void {
  const msg = asRecord(obj.message);
  if (
    subagentParent(obj) === undefined &&
    typeof msg?.id === "string" &&
    msg.model !== "<synthetic>"
  ) {
    state.mainMessageIds.add(msg.id);
    if (typeof msg.model === "string") {
      state.answeringModel = msg.model;
    }
  }
}

function recordDocumentCalls(state: MutableParseState, obj: Record<string, unknown>): void {
  if (subagentParent(obj) !== undefined) return;
  for (const block of messageBlocks(obj)) {
    if (block.type === "tool_use" && block.name === STRUCTURED_OUTPUT_TOOL) {
      state.documentCallIds.add(block.id);
    } else if (block.type === "tool_result" && state.documentCallIds.has(block.tool_use_id)) {
      state.documentRefused = Boolean(block.is_error);
    }
  }
}

function handleClaudeRateLimit(state: MutableParseState, obj: Record<string, unknown>): void {
  const info = asRecord(obj.rate_limit_info) ?? obj;
  const rateEvent = buildRateLimitEvent({
    sequence: state.events.length,
    harness: state.harness,
    window: typeof info.rateLimitType === "string" ? info.rateLimitType : "default",
    status: typeof info.status === "string" ? info.status : "warning",
    utilization: typeof info.utilization === "number" ? info.utilization : null,
    rawResetsAt: info.resetsAt ?? info.resets_at,
  });
  state.events.push(rateEvent);
  state.limitRejected = info.status === "rejected" && !info.isUsingOverage;
  // Why: an earlier event may name the time of another limit, so a refusal never takes it over.
  state.resetsAt = rateEvent.rateLimit?.resetsAt ?? (state.limitRejected ? null : state.resetsAt);
}

function recordResultProblems(state: MutableParseState, obj: Record<string, unknown>): void {
  state.problems.length = 0;
  if (state.apiErrorStatus !== undefined && typeof obj.result === "string" && obj.result !== "") {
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

// Token totals with subagents: https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage
function resultUsage(obj: Record<string, unknown>): AgentUsage {
  const models = Object.values(asRecord(obj.modelUsage) ?? {}).map(asRecord);
  if (models.length === 0) {
    return mergeAgentUsage(emptyAgentUsage(), extractUsageFromRecord(obj.usage));
  }
  return models.reduce<AgentUsage>(
    (sum, model) =>
      mergeAgentUsage(
        sum,
        extractUsageFromRecord({
          inputTokens: model?.inputTokens,
          outputTokens: model?.outputTokens,
          cacheReadTokens: model?.cacheReadInputTokens,
          cacheWriteTokens: model?.cacheCreationInputTokens,
        }),
      ),
    emptyAgentUsage(),
  );
}

function handleClaudeResult(state: MutableParseState, obj: Record<string, unknown>): void {
  const usage = resultUsage(obj);
  state.usage = usage;
  state.costUsd = extractResultCostUsd(obj) ?? state.costUsd;
  state.durationMs = extractResultDurationMs(obj) ?? state.durationMs;
  if (state.mainMessageIds.size > 0) {
    state.turnsUsed = state.mainMessageIds.size;
  } else if (typeof obj.num_turns === "number" && obj.num_turns > 0) {
    state.turnsUsed = Math.trunc(obj.num_turns);
  }
  if (obj.structured_output !== undefined) {
    state.structuredOutput = obj.structured_output;
  }
  if (typeof obj.result === "string" && obj.result !== "") {
    state.textChunks.push(obj.result);
  }
  state.stopReasonHint = obj.subtype === "error_max_turns" ? "max-turns" : undefined;
  const endedByApiError = Boolean(obj.is_error) && obj.subtype === "success";
  state.limitRejected &&= endedByApiError;
  state.apiErrorStatus =
    obj.is_error && typeof obj.api_error_status === "number" ? obj.api_error_status : undefined;
  recordResultProblems(state, obj);
  pushEvent(state, {
    kind: "session.result",
    usage: toCanonicalTranscriptUsage(usage),
    costUsd: state.costUsd,
    durationMs: state.durationMs,
    ...(typeof obj.result === "string" ? { text: obj.result } : {}),
    ...(obj.is_error ? { isError: true } : {}),
    ...(state.stopReasonHint === undefined ? {} : { stopReason: state.stopReasonHint }),
  });
}

function handleClaudeAssistant(state: MutableParseState, obj: Record<string, unknown>): void {
  recordDocumentCalls(state, obj);
  recordMainResponse(state, obj);
  const parentToolUseId = subagentParent(obj);
  if (parentToolUseId === undefined) state.turnsUsed += 1;
  const msg = asRecord(obj.message);
  const model = typeof msg?.model === "string" ? msg.model : undefined;
  if (model !== undefined && model !== "<synthetic>") {
    state.modelsUsed.add(model);
  }
  for (const block of messageBlocks(obj)) {
    recordClaudeAssistantBlock(state, block, model, parentToolUseId);
  }
}

function extractBlockLiveEntries(block: Record<string, unknown>): readonly LiveLogEntry[] {
  if (block.type === "text" && typeof block.text === "string") {
    return block.text
      .split(/[\r\n]+/u)
      .filter((line) => line.trim() !== "")
      .map((line) => ({ kind: "text" as const, text: line }));
  }
  if (block.type === "tool_use") {
    return [
      {
        kind: "tool-call" as const,
        toolName: String(block.name ?? ""),
        toolInput: asRecord(block.input) ?? {},
      },
    ];
  }
  return [];
}

function parseJsonMessage(rawLine: string): Record<string, unknown> | null {
  const trimmed = rawLine.trim();
  if (trimmed === "") return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function parseClaudeLiveLogLine(rawLine: string): LiveLogParsedLine | null {
  const message = parseJsonMessage(rawLine);
  if (message === null) return null;
  if (message.type === "user") return { kind: "turn-reset" };
  if (message.type !== "assistant" || typeof message.error === "string") return null;

  const entries = messageBlocks(message).flatMap(extractBlockLiveEntries);
  return entries.length > 0 ? { kind: "turn-lines", entries } : null;
}

export function isClaudeResultLine(line: string): boolean {
  return line.includes('"result"') && parseJsonRecord(line)?.type === "result";
}

export function handleClaudeEvent(state: MutableParseState, obj: Record<string, unknown>): void {
  switch (obj.type) {
    case "system":
      pushEvent(state, {
        kind: "session.start",
        role: "system",
        ...(typeof obj.model === "string" ? { model: obj.model } : {}),
      });
      break;
    case "assistant":
      handleClaudeAssistant(state, obj);
      break;
    case "user":
      recordDocumentCalls(state, obj);
      break;
    case "rate_limit_event":
      handleClaudeRateLimit(state, obj);
      break;
    case "result":
      handleClaudeResult(state, obj);
      break;
    default:
  }
}
