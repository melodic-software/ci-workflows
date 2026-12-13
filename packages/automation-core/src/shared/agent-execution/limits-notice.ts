/**
 * Preserves `#1456` `discloseLimits` prompt notice formatting so agents receive deterministic
 * turn/timeout bounds when enabled per stage or harness driver.
 */

import type { DiscloseLimitsConfig } from "#shared/kernel/index.ts";

/** Formats runtime turn and timeout limit disclosures for prompt delivery, or empty string when omitted. */
export function formatLimitsNotice(
  config: DiscloseLimitsConfig | undefined,
  maxTurns: number,
): string {
  if (config === undefined) {
    return "";
  }
  const lines: string[] = [];
  if (config.maxTurns === true) {
    lines.push(
      `Runtime limit: max_turns=${Math.max(1, Math.trunc(maxTurns))}. Prioritize concise progress and finish before turn exhaustion.`,
    );
  }
  if (
    typeof config.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs)
  ) {
    const seconds = Math.max(1, Math.round(config.timeoutMs / 1000));
    lines.push(`Runtime limit: timeout=${seconds}s.`);
  }
  if (typeof config.notice === "string" && config.notice.trim() !== "") {
    lines.push(config.notice.trim());
  }
  if (lines.length === 0) {
    return "";
  }
  return `\n\n[execution-limits]\n${lines.join("\n")}\n`;
}
