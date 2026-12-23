/**
 * Preserves `#1456` `discloseLimits` prompt notice formatting so agents receive deterministic
 * turn/timeout bounds, UTC clock timestamps, and stage-calibrated pacing across all harness drivers.
 */

import type { DiscloseLimitsConfig } from "#shared/kernel/index.ts";

const FAST_FINISH_STAGES: ReadonlySet<string> = new Set([
  "work-triage",
  "triage-work-item",
  "triage",
]);

const THOROUGH_STAGES: ReadonlySet<string> = new Set([
  "security-review",
  "code-review",
  "spec-verify",
  "research",
  "exploration",
  "architecture-scanning",
  "work-implementation",
  "pull-request-unblocking",
  "mutation-testing",
]);

/** Returns stage-calibrated pacing guidance (thoroughness-first vs fast-finish). */
export function getStagePacingNotice(stage?: string | undefined): string {
  const normalized = (stage ?? "").trim().toLowerCase();
  if (FAST_FINISH_STAGES.has(normalized)) {
    return "Pacing: finish concisely and promptly once classification criteria are verified, well before turn or timeout limits.";
  }
  if (THOROUGH_STAGES.has(normalized)) {
    return "Pacing: use the available turn and time budget for thorough verification before finalizing, while wrapping up cleanly before the deadline.";
  }
  return "Pacing: use the available budget purposefully for verified progress and finish cleanly before turn or timeout exhaustion.";
}

/**
 * Builds a frozen `DiscloseLimitsConfig` with turn disclosure, resolved timeout/deadline, and stage
 * pacing. Only Claude Code enforces a turn cap, so the other drivers pass `maxTurns: false`.
 */
export function buildStageDiscloseLimits(params: {
  readonly stage?: string | undefined;
  readonly maxTurns?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
  readonly notice?: string | undefined;
}): DiscloseLimitsConfig {
  const hasTimeout =
    typeof params.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0;
  const timeoutMs = hasTimeout
    ? Math.max(1, Math.trunc(params.timeoutMs as number))
    : undefined;
  const baseStartMs =
    typeof params.startedAtMs === "number" &&
    Number.isFinite(params.startedAtMs)
      ? Math.trunc(params.startedAtMs)
      : Date.now();
  const startedAt =
    timeoutMs !== undefined ? new Date(baseStartMs).toISOString() : undefined;
  const deadlineAt =
    timeoutMs !== undefined
      ? new Date(baseStartMs + timeoutMs).toISOString()
      : undefined;
  const notice =
    typeof params.notice === "string" && params.notice.trim() !== ""
      ? params.notice.trim()
      : getStagePacingNotice(params.stage);
  return Object.freeze({
    maxTurns: params.maxTurns ?? true,
    ...(timeoutMs !== undefined ? { timeoutMs, startedAt, deadlineAt } : {}),
    notice,
  });
}

function formatTimeoutLimitLine(
  config: DiscloseLimitsConfig,
): string | undefined {
  if (
    typeof config.timeoutMs !== "number" ||
    !Number.isFinite(config.timeoutMs) ||
    config.timeoutMs <= 0
  ) {
    return undefined;
  }
  const seconds = Math.max(1, Math.round(config.timeoutMs / 1000));
  const parts = [`timeout=${seconds}s`];
  const startedAt = config.startedAt?.trim() ?? "";
  const deadlineAt = config.deadlineAt?.trim() ?? "";
  if (startedAt !== "") parts.push(`started_at=${startedAt}`);
  if (deadlineAt !== "") parts.push(`deadline_at=${deadlineAt}`);
  return `Runtime limit: ${parts.join(", ")}.`;
}

/** Formats runtime turn, timeout, clock, and pacing disclosures for prompt delivery, or empty string when omitted. */
export function formatLimitsNotice(
  config: DiscloseLimitsConfig | undefined,
  maxTurns: number,
  options?: { readonly stage?: string | undefined },
): string {
  if (config === undefined) {
    return "";
  }
  const lines: string[] = [];
  if (config.maxTurns === true) {
    lines.push(
      `Runtime limit: max_turns=${Math.max(1, Math.trunc(maxTurns))}.`,
    );
  }
  const timeoutLine = formatTimeoutLimitLine(config);
  if (timeoutLine !== undefined) {
    lines.push(timeoutLine);
  }
  const customNotice = config.notice?.trim() ?? "";
  const effectiveNotice =
    customNotice !== ""
      ? customNotice
      : lines.length > 0
        ? getStagePacingNotice(options?.stage)
        : "";
  if (effectiveNotice !== "") {
    lines.push(effectiveNotice);
  }
  if (lines.length === 0) {
    return "";
  }
  return `\n\n[execution-limits]\n${lines.join("\n")}\n`;
}
