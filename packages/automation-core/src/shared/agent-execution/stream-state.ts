/**
 * Shared stream-parser state carrier and pure field extractors.
 */

import type {
  AgentUsage,
  HarnessId,
  StopReason,
} from "#shared/kernel/index.ts";
import {
  buildCanonicalEvent,
  type CanonicalTranscriptEvent,
} from "./canonical-transcript.ts";

export interface ParsedStreamResult {
  readonly harness: HarnessId;
  readonly canonicalEvents: readonly CanonicalTranscriptEvent[];
  readonly finalText: string;
  readonly structuredOutput?: unknown;
  /** The last result for a document the agent submitted was a refusal. */
  readonly documentRefused?: boolean | undefined;
  readonly usage: AgentUsage;
  /** For Claude Code, the turns `--max-turns` counts, which is fewer than its `num_turns`. */
  readonly turnsUsed: number;
  readonly modelsUsed: readonly string[];
  readonly costUsd: number | null;
  readonly durationMs: number | null;
  readonly resetsAt: string | null;
  readonly stopReasonHint?: StopReason | undefined;
  readonly harnessProblems: readonly string[];
  /** HTTP status of the API error that ended the run, from its result event. */
  readonly apiErrorStatus?: number | undefined;
  /** The run ended while the provider was refusing requests over a limit. */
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

/** Appends an event with the next sequence number and the harness of this run. */
export function pushEvent(
  state: MutableParseState,
  fields: Omit<
    Parameters<typeof buildCanonicalEvent>[0],
    "sequence" | "harness"
  >,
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
  const promptDetails = asRecord(rec.prompt_tokens_details);
  const completionDetails = asRecord(rec.completion_tokens_details);
  return {
    inputTokens: asNumber(
      rec.input_tokens ?? rec.prompt_tokens ?? rec.inputTokens,
    ),
    outputTokens: asNumber(
      rec.output_tokens ?? rec.completion_tokens ?? rec.outputTokens,
    ),
    cacheReadTokens: asNumber(
      rec.cache_read_input_tokens ??
        rec.cached_input_tokens ??
        rec.cached ??
        promptDetails?.cached_tokens ??
        rec.cacheReadTokens,
    ),
    cacheWriteTokens: asNumber(
      rec.cache_creation_input_tokens ?? rec.cacheWriteTokens,
    ),
    reasoningTokens: asNumber(
      rec.reasoning_tokens ??
        completionDetails?.reasoning_tokens ??
        rec.reasoningTokens,
    ),
    ...(typeof rec.contextWindow === "number"
      ? { contextWindowTokens: rec.contextWindow }
      : {}),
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

export function normalizeHarnessAlias(harnessOrProvider: string): HarnessId {
  switch (harnessOrProvider) {
    case "claude":
    case "claude-code":
    case "anthropic":
      return "claude-code";
    case "codex":
    case "codex-cli":
    case "openai":
      return "codex-cli";
    case "gemini":
    case "gemini-cli":
    case "google":
      return "gemini-cli";
    case "opencode":
      return "opencode";
    default:
      return "openai-compatible-http";
  }
}
