/**
 * Multi-harness stream & JSON output parser orchestrating Claude, Codex, Gemini,
 * OpenCode, and OpenAI-compatible HTTP normalizers.
 */

import { buildCanonicalEvent } from "./canonical-transcript.ts";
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
} from "./stream-state.ts";

export type { ParsedStreamResult };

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

  const trimmedWhole = stdout.trim();
  let parsedWholeDocument = false;
  if (harness === "openai-compatible-http" && trimmedWhole !== "") {
    let wholeRecord: Readonly<Record<string, unknown>> | null = null;
    try {
      wholeRecord = asRecord(JSON.parse(trimmedWhole));
    } catch {
      wholeRecord = null;
    }
    if (wholeRecord !== null) {
      dispatchParsedObject(state, wholeRecord);
      parsedWholeDocument = true;
    }
  }

  if (!parsedWholeDocument) {
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const trimmed = rawLine.trim();
      if (trimmed === "") {
        continue;
      }
      let record: Readonly<Record<string, unknown>> | null = null;
      try {
        record = asRecord(JSON.parse(trimmed));
      } catch {
        record = null;
      }
      if (record !== null) {
        dispatchParsedObject(state, record);
        continue;
      }
      state.events.push(
        buildCanonicalEvent({
          sequence: state.events.length,
          harness,
          kind: "log",
          text: trimmed,
        }),
      );
    }
  }

  const finalText = state.textChunks.join("\n").trim();
  const lastChunk =
    state.textChunks.length > 0
      ? (state.textChunks[state.textChunks.length - 1] ?? "").trim()
      : "";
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
    modelsUsed: Object.freeze([...state.modelsUsed]),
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
