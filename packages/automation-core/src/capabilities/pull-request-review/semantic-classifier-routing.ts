/**
 * Pure mode-aware routing for semantic merge-risk classifier outcomes inside
 * `pull-request-review` verdict reduction. Uses `#shared/kernel` contracts only
 * so `pull-request-review` stays decoupled from sibling capabilities.
 * Zero Node builtins, zero I/O.
 */

import type { SemanticClassifierOutcome } from "#shared/kernel/index.ts";
import type { ReviewFindingRecord } from "./verdict-types.ts";

export const SECURITY_HOLD_REASON =
  "security-review held: this change counts as security-sensitive, the review stopped at a usage or credit limit, and Codex gave no clean security review of this commit or may have made a security finding on it. Re-run all jobs of this run once the limit has reset or credit is available.";

const BLOCKING_SECURITY_SEVERITIES = new Set(["error", "critical"]);

export function hasBlockingSecurityFinding(
  findings: readonly ReviewFindingRecord[],
): boolean {
  return findings.some((finding) =>
    BLOCKING_SECURITY_SEVERITIES.has(
      String(finding?.severity ?? "")
        .trim()
        .toLowerCase(),
    ),
  );
}

export function routeSemanticClassifierOutcome(params: {
  readonly outcome?: SemanticClassifierOutcome | undefined;
  readonly holdReasons: string[];
  readonly advisoryReasons: string[];
}): { readonly verifyHold: boolean } {
  const { outcome, holdReasons, advisoryReasons } = params;
  if (!outcome || outcome.status === "skip") {
    return { verifyHold: false };
  }
  if (outcome.status === "hold") {
    holdReasons.push(outcome.reason);
    return { verifyHold: true };
  }
  if (outcome.status === "advisory-hold") {
    advisoryReasons.push(`[advisory semantic-classifier] ${outcome.reason}`);
    return { verifyHold: false };
  }
  if (outcome.breakGlassApplied) {
    advisoryReasons.push(`[break-glass semantic-classifier] ${outcome.reason}`);
  }
  return { verifyHold: false };
}
