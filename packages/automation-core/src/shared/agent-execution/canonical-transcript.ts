import type {
  AgentUsage,
  CanonicalTranscriptEvent,
  CanonicalTranscriptKind,
  CanonicalTranscriptUsage,
  HarnessId,
} from "#shared/kernel/index.ts";
import { toNonNegativeInt } from "#shared/telemetry/otel-telemetry.ts";

import { normalizeResetTimestamp } from "./stream-metadata.ts";

export type { CanonicalTranscriptEvent, CanonicalTranscriptKind, CanonicalTranscriptUsage };

export function toCanonicalTranscriptUsage(usage: AgentUsage): CanonicalTranscriptUsage {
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
    typeof params.utilization === "number" && Number.isFinite(params.utilization)
      ? Math.min(1, Math.max(0, params.utilization))
      : null;
  return buildCanonicalEvent({
    sequence: params.sequence,
    harness: params.harness,
    kind: "rate_limit",
    ...(params.timestamp === undefined ? {} : { timestamp: params.timestamp }),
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
  return events.map((event) => JSON.stringify(event)).join("\n") + (events.length > 0 ? "\n" : "");
}
