/**
 * Parser of the harness's `stream-json` output.
 */

import { handleClaudeEvent } from "./stream-claude.ts";
import { emptyAgentUsage, extractResetsAt } from "./stream-metadata.ts";
import {
  asRecord,
  type MutableParseState,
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
  handleClaudeEvent(state, obj);
}

/**
 * Parses scrubbed stdout into canonical transcript events, token/cost telemetry, and candidate
 * structured output. A cut stdout gives a document only when the harness submitted one.
 */
export function parseAgentStream(
  stdout: string,
  stdoutCut = false,
): ParsedStreamResult {
  const state: MutableParseState = {
    harness: "claude-code",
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

  const finalText = state.textChunks.join("\n").trim();
  const lastChunk = state.textChunks.at(-1) ?? "";
  const structuredOutput =
    state.structuredOutput !== undefined || state.documentRefused || stdoutCut
      ? state.structuredOutput
      : (parseJsonFromMarkdownText(lastChunk) ??
        parseJsonFromMarkdownText(finalText));

  return Object.freeze({
    harness: state.harness,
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
