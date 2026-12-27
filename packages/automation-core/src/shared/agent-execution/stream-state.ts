import type { AgentUsage, HarnessId, StopReason } from "#shared/kernel/index.ts";

import { buildCanonicalEvent, type CanonicalTranscriptEvent } from "./canonical-transcript.ts";
import { emptyAgentUsage, extractResetsAt } from "./stream-metadata.ts";

export interface ParsedStreamResult {
  readonly harness: HarnessId;
  readonly canonicalEvents: readonly CanonicalTranscriptEvent[];
  readonly finalText: string;
  readonly structuredOutput?: unknown;
  readonly documentRefused?: boolean | undefined;
  readonly usage: AgentUsage;
  readonly turnsUsed: number;
  readonly modelsUsed: readonly string[];
  readonly costUsd: number | null;
  readonly durationMs: number | null;
  readonly resetsAt: string | null;
  readonly stopReasonHint?: StopReason | undefined;
  readonly harnessProblems: readonly string[];
  readonly apiErrorStatus?: number | undefined;
  readonly limitRejected?: boolean | undefined;
}

export interface MutableParseState {
  readonly harness: HarnessId;
  readonly events: CanonicalTranscriptEvent[];
  readonly textChunks: string[];
  readonly modelsUsed: Set<string>;
  answeringModel: string | undefined;
  readonly problems: string[];
  readonly documentCallIds: Set<unknown>;
  readonly mainMessageIds: Set<string>;
  documentRefused: boolean;
  limitRejected: boolean;
  apiErrorStatus: number | undefined;
  structuredOutput: unknown;
  usage: AgentUsage;
  turnsUsed: number;
  costUsd: number | null;
  durationMs: number | null;
  resetsAt: string | null;
  stopReasonHint: StopReason | undefined;
}

export function pushEvent(
  state: MutableParseState,
  fields: Omit<Parameters<typeof buildCanonicalEvent>[0], "sequence" | "harness">,
): void {
  state.events.push(
    buildCanonicalEvent({
      sequence: state.events.length,
      harness: state.harness,
      ...fields,
    }),
  );
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function extractUsageFromRecord(raw: unknown): Partial<AgentUsage> {
  const rec = asRecord(raw);
  if (rec === null) {
    return {};
  }
  return {
    inputTokens: asNumber(rec.input_tokens ?? rec.inputTokens),
    outputTokens: asNumber(rec.output_tokens ?? rec.outputTokens),
    cacheReadTokens: asNumber(rec.cache_read_input_tokens ?? rec.cacheReadTokens),
    cacheWriteTokens: asNumber(rec.cache_creation_input_tokens ?? rec.cacheWriteTokens),
    reasoningTokens: asNumber(rec.reasoning_tokens ?? rec.reasoningTokens),
    ...(typeof rec.contextWindow === "number" ? { contextWindowTokens: rec.contextWindow } : {}),
  };
}

function extractFirstFencedBlock(text: string): string | undefined {
  const openIdx = text.indexOf("```");
  if (openIdx < 0) {
    return undefined;
  }
  let contentStart = openIdx + 3;
  if (text.slice(contentStart, contentStart + 4).toLowerCase() === "json") {
    contentStart += 4;
  }
  const closeIdx = text.indexOf("```", contentStart);
  if (closeIdx < 0) {
    return undefined;
  }
  return text.slice(contentStart, closeIdx).trim();
}

export function parseJsonFromMarkdownText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") {
    return undefined;
  }
  const candidate = extractFirstFencedBlock(trimmed) ?? trimmed;
  if (!candidate.startsWith("{") && !candidate.startsWith("[")) {
    return undefined;
  }
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

export type StreamEventHandler = (state: MutableParseState, obj: Record<string, unknown>) => void;

export interface ParseJsonLinesStreamOptions {
  readonly harness: HarnessId;
  readonly handleEvent: StreamEventHandler;
  readonly onEnd?: ((state: MutableParseState) => void) | undefined;
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function finalizeParsedStream(state: MutableParseState, stdoutCut: boolean): ParsedStreamResult {
  const finalText = state.textChunks.join("\n").trim();
  const lastChunk = state.textChunks.at(-1) ?? "";
  const structuredOutput =
    state.structuredOutput !== undefined || state.documentRefused || stdoutCut
      ? state.structuredOutput
      : (parseJsonFromMarkdownText(lastChunk) ?? parseJsonFromMarkdownText(finalText));
  const modelsUsed = Object.freeze([
    ...new Set([
      ...(state.answeringModel === undefined ? [] : [state.answeringModel]),
      ...state.modelsUsed,
    ]),
  ]);

  return Object.freeze({
    harness: state.harness,
    canonicalEvents: Object.freeze(state.events),
    finalText,
    ...(structuredOutput === undefined ? {} : { structuredOutput }),
    ...(state.documentRefused ? { documentRefused: true } : {}),
    usage: state.usage,
    turnsUsed: state.turnsUsed,
    modelsUsed,
    costUsd: state.costUsd,
    durationMs: state.durationMs,
    resetsAt: state.resetsAt,
    ...(state.stopReasonHint === undefined ? {} : { stopReasonHint: state.stopReasonHint }),
    harnessProblems: Object.freeze(state.problems),
    ...(state.apiErrorStatus === undefined ? {} : { apiErrorStatus: state.apiErrorStatus }),
    ...(state.limitRejected ? { limitRejected: true } : {}),
  });
}

export function parseJsonLinesStream(
  stdout: string,
  stdoutCut: boolean,
  options: ParseJsonLinesStreamOptions,
): ParsedStreamResult {
  const state: MutableParseState = {
    harness: options.harness,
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
      const reset = extractResetsAt(record);
      if (reset !== null) {
        state.resetsAt = reset;
      }
      options.handleEvent(state, record);
      continue;
    }
    pushEvent(state, { kind: "log", text: trimmed });
  }

  options.onEnd?.(state);
  return finalizeParsedStream(state, stdoutCut);
}
