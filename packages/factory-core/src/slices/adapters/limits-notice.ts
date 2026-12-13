/**
 * Pure formatter for the hard-limits line an adapter prepends to an agent prompt.
 */

const MS_PER_MINUTE = 60_000;

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * The sentence telling an agent the hard limits it runs under, or "" when none is set.
 * Matches `limitsNotice` in `.github/actions/run-claude-cli/lane-stream.cjs`.
 */
export function formatLimitsNotice(
  maxTurns: number | undefined,
  timeoutMs: number | undefined,
): string {
  const limits: string[] = [];
  if (maxTurns !== undefined && Number.isInteger(maxTurns) && maxTurns > 0) {
    limits.push(plural(maxTurns, "turn"));
  }
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    limits.push(
      timeoutMs % MS_PER_MINUTE === 0
        ? plural(timeoutMs / MS_PER_MINUTE, "minute")
        : plural(Math.ceil(timeoutMs / 1000), "second"),
    );
  }
  if (limits.length === 0) return "";
  const stop =
    limits.length === 1
      ? limits[0]
      : `${limits.join(" or ")}, whichever comes first`;
  return `This run is stopped at ${stop}. Use what the task needs within that; if it cannot all fit, leave the finished part coherent and say what remains.`;
}
