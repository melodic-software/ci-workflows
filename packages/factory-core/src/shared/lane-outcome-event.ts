/**
 * Pure redacted `lane-outcome` JSONL telemetry builder and credential/token sanitizers.
 * Zero Node builtins, zero I/O.
 */

const SAFE_CREDENTIAL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/u;
const SECRET_VALUE_PREFIXES = [
  /^sk-/iu,
  /^gh[pousr]_/u,
  /^github_pat_/u,
  /^AIza/u,
  /^xox[baprs]-/u,
  /^eyJ/u,
];
const CLOSED_TOKEN_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/iu;

/**
 * Sanitize a credential secret/role name so raw secret values are never emitted.
 */
export function sanitizeCredentialName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SAFE_CREDENTIAL_NAME_PATTERN.test(trimmed)) return null;
  if (SECRET_VALUE_PREFIXES.some((pattern) => pattern.test(trimmed))) {
    return null;
  }
  return trimmed;
}

/**
 * Sanitize a closed low-cardinality token such as `stopReason` or `fallbackReason`.
 */
export function sanitizeClosedToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return CLOSED_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
}

export type LaneOutcomeUsage = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreation?: number;
};

export type LaneOutcomeEvent = {
  readonly schemaVersion: 1;
  readonly kind: "lane-outcome";
  readonly recordedAt: string;
  readonly lane: string;
  readonly stage: string;
  readonly legId?: string;
  readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
  readonly failureClass?: string;
  readonly handoff?: boolean;
  readonly handoffReason?: string;
  readonly fallbackReason?: string;
  readonly stopReason?: string;
  readonly credential?: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly runId?: number;
  readonly runAttempt?: number;
  readonly entityKind?: string;
  readonly entityId?: string;
  readonly durationMs?: number;
  readonly turns?: number;
  readonly maxTurns?: number;
  readonly effort?: string;
  readonly models?: readonly string[];
  readonly usage?: LaneOutcomeUsage;
  readonly costUsd?: number;
  /** Count of task or environment problems the agent listed in `harness_problems`. */
  readonly harnessProblems?: number;
};

export interface LaneOutcomeEventInput {
  readonly lane: string;
  readonly stage: string;
  readonly legId?: string | null;
  readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
  readonly failureClass?: string | null;
  readonly handoff?: boolean | null;
  readonly handoffReason?: string | null;
  readonly fallbackReason?: string | null;
  readonly stopReason?: string | null;
  readonly credential?: string | null;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | null;
  readonly runId?: number | string | null;
  readonly runAttempt?: number | string | null;
  readonly entityKind?: string | null;
  readonly entityId?: string | number | null;
  readonly durationMs?: number | null;
  readonly turns?: number | null;
  readonly maxTurns?: number | null;
  readonly effort?: string | null;
  readonly models?: readonly string[];
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheCreationTokens?: number | null;
  readonly costUsd?: number | null;
  readonly harnessProblems?: number | null;
  readonly recordedAt: string;
}

/**
 * Build a redacted public-safe `lane-outcome` JSONL telemetry record.
 */
export function buildLaneOutcomeEvent(
  input: LaneOutcomeEventInput,
): LaneOutcomeEvent {
  const rawOutcome = String(input.outcome);
  const normalizedOutcome =
    rawOutcome === "skipped"
      ? "skip"
      : rawOutcome === "cancelled"
        ? "cancellation"
        : input.outcome;
  const legId = typeof input.legId === "string" ? input.legId.trim() : "";
  const handoffReason = sanitizeClosedToken(input.handoffReason);
  const fallbackReason = sanitizeClosedToken(input.fallbackReason);
  const stopReason = sanitizeClosedToken(input.stopReason);
  const credential = sanitizeCredentialName(input.credential);
  const effort = sanitizeClosedToken(input.effort);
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
    outcome: normalizedOutcome,
    ...(input.failureClass ? { failureClass: input.failureClass } : {}),
    ...(typeof input.handoff === "boolean" ? { handoff: input.handoff } : {}),
    ...(handoffReason ? { handoffReason } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(credential ? { credential } : {}),
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    ...(input.runId !== undefined && input.runId !== null
      ? { runId: Number(input.runId) }
      : {}),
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
