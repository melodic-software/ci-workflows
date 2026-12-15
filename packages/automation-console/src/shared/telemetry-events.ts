/**
 * Pure console `lane-outcome` telemetry event constructor.
 * Zero Node builtins, zero I/O.
 */

import {
  sanitizeClosedTokenKey,
  sanitizeCredentialToken,
} from "./kpi-types.ts";
import {
  normalizeConsoleTelemetryRecord,
  normalizeOutcomeToken,
} from "./telemetry-normalizer.ts";

export { normalizeConsoleTelemetryRecord };

export interface ConsoleOutcomeUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreation?: number | undefined;
}

export interface ConsoleOutcomeEvent {
  readonly schemaVersion: 1;
  readonly kind: "lane-outcome";
  readonly recordedAt: string;
  readonly lane: string;
  readonly stage: string;
  readonly legId?: string | undefined;
  readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
  readonly failureClass?: string | undefined;
  readonly handoff?: boolean | undefined;
  readonly handoffReason?: string | undefined;
  readonly fallbackReason?: string | undefined;
  readonly stopReason?: string | undefined;
  readonly credential?: string | undefined;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly runId?: number | string | undefined;
  readonly runAttempt?: number | undefined;
  readonly entityKind?: string | undefined;
  readonly entityId?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly turns?: number | undefined;
  readonly maxTurns?: number | undefined;
  readonly effort?: string | undefined;
  readonly models?: readonly string[] | undefined;
  readonly usage?: ConsoleOutcomeUsage | undefined;
  readonly costUsd?: number | undefined;
  readonly harnessProblems?: number | undefined;
}

export interface ConsoleOutcomeEventInput {
  readonly lane: string;
  readonly stage: string;
  readonly legId?: string | null | undefined;
  readonly outcome:
    | "success"
    | "failure"
    | "timeout"
    | "skip"
    | "skipped"
    | "cancellation"
    | "cancelled";
  readonly failureClass?: string | null | undefined;
  readonly handoff?: boolean | null | undefined;
  readonly handoffReason?: string | null | undefined;
  readonly fallbackReason?: string | null | undefined;
  readonly stopReason?: string | null | undefined;
  readonly credential?: string | null | undefined;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | null | undefined;
  readonly runId?: number | string | null | undefined;
  readonly runAttempt?: number | string | null | undefined;
  readonly entityKind?: string | null | undefined;
  readonly entityId?: string | number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly turns?: number | null | undefined;
  readonly maxTurns?: number | null | undefined;
  readonly effort?: string | null | undefined;
  readonly models?: readonly string[] | undefined;
  readonly inputTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly cacheReadTokens?: number | null | undefined;
  readonly cacheCreationTokens?: number | null | undefined;
  readonly costUsd?: number | null | undefined;
  readonly harnessProblems?: number | null | undefined;
  readonly recordedAt: string;
}

function normalizeRunIdValue(
  raw: number | string | null | undefined,
): number | string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") return raw;
  return /^\d+$/u.test(raw) ? Number(raw) : raw;
}

/**
 * Build a redacted console `lane-outcome` telemetry record.
 */
export function buildConsoleOutcomeEvent(
  input: ConsoleOutcomeEventInput,
): ConsoleOutcomeEvent {
  const outcome = normalizeOutcomeToken(input.outcome);
  const legId = typeof input.legId === "string" ? input.legId.trim() : "";
  const handoffReason = sanitizeClosedTokenKey(input.handoffReason);
  const fallbackReason = sanitizeClosedTokenKey(input.fallbackReason);
  const stopReason = sanitizeClosedTokenKey(input.stopReason);
  const credential = sanitizeCredentialToken(input.credential);
  const effort = sanitizeClosedTokenKey(input.effort);
  const runId = normalizeRunIdValue(input.runId);
  const hasUsage =
    typeof input.inputTokens === "number" ||
    typeof input.outputTokens === "number" ||
    typeof input.cacheReadTokens === "number" ||
    typeof input.cacheCreationTokens === "number";

  return Object.freeze({
    schemaVersion: 1 as const,
    kind: "lane-outcome" as const,
    recordedAt: input.recordedAt,
    lane: input.lane,
    stage: input.stage,
    ...(legId ? { legId } : {}),
    outcome,
    ...(input.failureClass ? { failureClass: input.failureClass } : {}),
    ...(typeof input.handoff === "boolean" ? { handoff: input.handoff } : {}),
    ...(handoffReason ? { handoffReason } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(credential ? { credential } : {}),
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(input.runAttempt !== undefined && input.runAttempt !== null
      ? { runAttempt: Number(input.runAttempt) }
      : {}),
    ...(input.entityKind ? { entityKind: input.entityKind } : {}),
    ...(input.entityId !== undefined && input.entityId !== null
      ? { entityId: String(input.entityId) }
      : {}),
    ...(typeof input.durationMs === "number"
      ? { durationMs: input.durationMs }
      : {}),
    ...(typeof input.turns === "number" ? { turns: input.turns } : {}),
    ...(typeof input.maxTurns === "number" ? { maxTurns: input.maxTurns } : {}),
    ...(effort ? { effort } : {}),
    ...(Array.isArray(input.models) && input.models.length > 0
      ? { models: Object.freeze(input.models.slice(0, 8)) }
      : {}),
    ...(hasUsage
      ? {
          usage: Object.freeze({
            input: input.inputTokens ?? 0,
            output: input.outputTokens ?? 0,
            cacheRead: input.cacheReadTokens ?? 0,
            ...(typeof input.cacheCreationTokens === "number"
              ? { cacheCreation: input.cacheCreationTokens }
              : {}),
          }),
        }
      : {}),
    ...(typeof input.costUsd === "number" ? { costUsd: input.costUsd } : {}),
    ...(Number.isSafeInteger(input.harnessProblems) &&
    (input.harnessProblems as number) >= 0
      ? { harnessProblems: input.harnessProblems as number }
      : {}),
  });
}
