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

function timeoutFields(
  rawTimeoutMs: number | undefined,
  startMs: number,
): Pick<DiscloseLimitsConfig, "timeoutMs" | "startedAt" | "deadlineAt"> {
  if (typeof rawTimeoutMs !== "number" || !Number.isFinite(rawTimeoutMs) || rawTimeoutMs <= 0) {
    return {};
  }
  const timeoutMs = Math.max(1, Math.trunc(rawTimeoutMs));
  return {
    timeoutMs,
    startedAt: new Date(startMs).toISOString(),
    deadlineAt: new Date(startMs + timeoutMs).toISOString(),
  };
}

export function buildStageDiscloseLimits(params: {
  readonly stage?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
  readonly notice?: string | undefined;
  readonly maxTurns?: boolean | undefined;
}): DiscloseLimitsConfig {
  const baseStartMs =
    typeof params.startedAtMs === "number" && Number.isFinite(params.startedAtMs)
      ? Math.trunc(params.startedAtMs)
      : Date.now();
  const notice =
    typeof params.notice === "string" && params.notice.trim() !== ""
      ? params.notice.trim()
      : getStagePacingNotice(params.stage);
  return Object.freeze({
    maxTurns: params.maxTurns ?? true,
    ...timeoutFields(params.timeoutMs, baseStartMs),
    notice,
  });
}

function formatTimeoutLimitLine(config: DiscloseLimitsConfig): string | undefined {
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

export function formatLimitsNotice(
  config: DiscloseLimitsConfig | undefined,
  maxTurns: number,
  options?: { readonly stage?: string | undefined; readonly maxSubagents?: number | undefined },
): string {
  if (config === undefined) {
    return "";
  }
  const lines: string[] = [];
  if (config.maxTurns === true) {
    lines.push(`Runtime limit: max_turns=${Math.max(1, Math.trunc(maxTurns))}.`);
  }
  if (options?.maxSubagents !== undefined) {
    lines.push(
      `Runtime limit: max_subagents=${options.maxSubagents}. Every subagent and every agent of a workflow counts, and the run is stopped when it asks for more. Merge what one writes in its own worktree before you finish.`,
    );
  }
  const timeoutLine = formatTimeoutLimitLine(config);
  if (timeoutLine !== undefined) {
    lines.push(timeoutLine);
  }
  const customNotice = config.notice?.trim() ?? "";
  const effectiveNotice =
    customNotice === ""
      ? lines.length > 0
        ? getStagePacingNotice(options?.stage)
        : ""
      : customNotice;
  if (effectiveNotice !== "") {
    lines.push(effectiveNotice);
  }
  if (lines.length === 0) {
    return "";
  }
  return `\n\n[execution-limits]\n${lines.join("\n")}\n`;
}
