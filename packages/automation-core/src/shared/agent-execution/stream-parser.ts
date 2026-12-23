/**
 * Multi-harness stream & JSON output parser orchestrating Claude, Codex, Gemini,
 * OpenCode, and OpenAI-compatible HTTP normalizers.
 */

import { handleClaudeEvent, handleCodexEvent } from "./stream-claude-codex.ts";
import {
  handleGeminiEvent,
  handleOpenAiHttpPayload,
  handleOpencodeEvent,
} from "./stream-gemini-opencode.ts";
import { emptyAgentUsage, extractResetsAt } from "./stream-metadata.ts";
import {
  asRecord,
  type MutableParseState,
  normalizeHarnessAlias,
  type ParsedStreamResult,
  parseJsonFromMarkdownText,
  pushEvent,
} from "./stream-state.ts";

export type { ParsedStreamResult };

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function dispatchParsedObject(
  state: MutableParseState,
  obj: Record<string, unknown>,
): void {
  const reset = extractResetsAt(obj);
  if (reset !== null) {
    state.resetsAt = reset;
  }
  switch (state.harness) {
    case "claude-code":
      handleClaudeEvent(state, obj);
      return;
    case "codex-cli":
      handleCodexEvent(state, obj);
      return;
    case "gemini-cli":
      handleGeminiEvent(state, obj);
      return;
    case "opencode":
      handleOpencodeEvent(state, obj);
      return;
    case "openai-compatible-http":
      handleOpenAiHttpPayload(state, obj);
      return;
  }
}

/**
 * Parses scrubbed stdout from any of the 5 Zone 2 harnesses into canonical transcript
 * events, token/cost telemetry, and candidate structured output. A cut stdout gives a document
 * only when the harness submitted one.
 */
export function parseAgentStream(
  stdout: string,
  harnessOrProvider = "claude-code",
  stdoutCut = false,
): ParsedStreamResult {
  const harness = normalizeHarnessAlias(harnessOrProvider);
  const state: MutableParseState = {
    harness,
    events: [],
    textChunks: [],
    modelsUsed: new Set(),
    answeringModel: undefined,
    problems: [],
    documentCallIds: new Set(),
    mainMessageIds: new Set(),
    documentRefused: false,
    limitRejected: false,
    apiErrorStatus: undefined,
    structuredOutput: undefined,
    usage: emptyAgentUsage(),
    turnsUsed: 0,
    costUsd: null,
    durationMs: null,
    resetsAt: null,
    stopReasonHint: undefined,
  };

  const wholeRecord =
    harness === "openai-compatible-http"
      ? parseJsonRecord(stdout.trim())
      : null;
  if (wholeRecord !== null) {
    dispatchParsedObject(state, wholeRecord);
  } else {
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const trimmed = rawLine.trim();
      if (trimmed === "") {
        continue;
      }
      const record = parseJsonRecord(trimmed);
      if (record !== null) {
        dispatchParsedObject(state, record);
        continue;
      }
      pushEvent(state, { kind: "log", text: trimmed });
    }
  }

  const finalText = state.textChunks.join("\n").trim();
  const lastChunk = state.textChunks.at(-1) ?? "";
  const structuredOutput =
    state.structuredOutput !== undefined || state.documentRefused || stdoutCut
      ? state.structuredOutput
      : (parseJsonFromMarkdownText(lastChunk) ??
        parseJsonFromMarkdownText(finalText));

  return Object.freeze({
    harness,
    canonicalEvents: Object.freeze(state.events),
    finalText,
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(state.documentRefused ? { documentRefused: true } : {}),
    usage: state.usage,
    turnsUsed: state.turnsUsed,
    modelsUsed: Object.freeze([
      ...new Set([
        ...(state.answeringModel !== undefined ? [state.answeringModel] : []),
        ...state.modelsUsed,
      ]),
    ]),
    costUsd: state.costUsd,
    durationMs: state.durationMs,
    resetsAt: state.resetsAt,
    ...(state.stopReasonHint !== undefined
      ? { stopReasonHint: state.stopReasonHint }
      : {}),
    harnessProblems: Object.freeze(state.problems),
    ...(state.apiErrorStatus !== undefined
      ? { apiErrorStatus: state.apiErrorStatus }
      : {}),
    ...(state.limitRejected ? { limitRejected: true } : {}),
  });
}
