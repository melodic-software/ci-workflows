/**
 * Canonical transcript event normalization and `canonical-transcript.v1.jsonl` formatting
 * matching `schemas/v1/canonical-transcript.schema.json`.
 */

import type {
  AgentUsage,
  HarnessId,
  StopReason,
} from "#shared/kernel/index.ts";
import { toNonNegativeInt } from "#shared/telemetry/otel-telemetry.ts";
import { normalizeResetTimestamp } from "./stream-metadata.ts";

export type CanonicalTranscriptKind =
  | "session.start"
  | "turn.assistant"
  | "tool.call"
  | "tool.result"
  | "rate_limit"
  | "error"
  | "log"
  | "session.result";

export interface CanonicalTranscriptUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
}

export interface CanonicalTranscriptEvent {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly timestamp: string;
  readonly kind: CanonicalTranscriptKind;
  readonly harness: HarnessId;
  readonly role?: "system" | "user" | "assistant" | "tool" | undefined;
  readonly turn?: number | undefined;
  readonly messageId?: string | undefined;
  readonly parentToolUseId?: string | null | undefined;
  readonly model?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolUseId?: string | undefined;
  readonly text?: string | undefined;
  readonly isError?: boolean | undefined;
  readonly error?:
    | {
        readonly code?: string | undefined;
        readonly status?: number | undefined;
        readonly message?: string | undefined;
      }
    | undefined;
  readonly stopReason?: StopReason | undefined;
  readonly usage?: CanonicalTranscriptUsage | undefined;
  readonly costUsd?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly rateLimit?:
    | {
        readonly window: string;
        readonly utilization?: number | null | undefined;
        readonly resetsAt?: string | null | undefined;
        readonly status: string;
      }
    | undefined;
}

export function toCanonicalTranscriptUsage(
  usage: AgentUsage,
): CanonicalTranscriptUsage {
  return Object.freeze({
    inputTokens: toNonNegativeInt(usage.inputTokens),
    outputTokens: toNonNegativeInt(usage.outputTokens),
    cacheReadTokens: toNonNegativeInt(usage.cacheReadTokens),
    cacheWriteTokens: toNonNegativeInt(usage.cacheWriteTokens),
    reasoningTokens: toNonNegativeInt(usage.reasoningTokens),
  });
}

export function buildCanonicalEvent(
  fields: Omit<CanonicalTranscriptEvent, "schemaVersion" | "timestamp"> & {
    readonly timestamp?: string | undefined;
  },
): CanonicalTranscriptEvent {
  const { timestamp, ...rest } = fields;
  return Object.freeze({
    ...rest,
    schemaVersion: 1 as const,
    timestamp: timestamp ?? new Date().toISOString(),
  });
}

export function buildRateLimitEvent(params: {
  readonly sequence: number;
  readonly harness: HarnessId;
  readonly window: string;
  readonly status: string;
  readonly utilization?: number | null | undefined;
  readonly rawResetsAt?: unknown;
  readonly timestamp?: string | undefined;
}): CanonicalTranscriptEvent {
  const resetsAt = normalizeResetTimestamp(params.rawResetsAt);
  const clampedUtil =
    typeof params.utilization === "number" &&
    Number.isFinite(params.utilization)
      ? Math.min(1, Math.max(0, params.utilization))
      : null;
  return buildCanonicalEvent({
    sequence: params.sequence,
    harness: params.harness,
    kind: "rate_limit",
    ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
    rateLimit: Object.freeze({
      window: params.window || "default",
      status: params.status || "unknown",
      utilization: clampedUtil,
      resetsAt,
    }),
  });
}

export function formatCanonicalTranscriptJsonl(
  events: readonly CanonicalTranscriptEvent[],
): string {
  return (
    events.map((event) => JSON.stringify(event)).join("\n") +
    (events.length > 0 ? "\n" : "")
  );
}
